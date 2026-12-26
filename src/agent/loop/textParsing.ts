import type { ChatMessage, ToolDefinition, ToolUseContentBlock } from '../../ollama/types.js';
import { resolveToolNameAlias } from '../executor/toolNameAlias.js';
import { findBalancedEnd } from '../delimiters.js';
import { tryJsonRepair } from '../jsonRepair.js';
import { isLibraryName } from '../fileRefs.js';
import { xmlParameterValue } from '../../ollama/streamUtils.js';

/**
 * A parsed name is dispatchable when it's in the catalog OR the executor's
 * tool-name aliasing can resolve it (create_file → write_file). Observed
 * live: llama3.2's final turn was a single bare-JSON `create_file` call —
 * the parser matched it, then dropped it here on the exact-name check, and
 * the run ended with the work undone. The alias name is preserved on the
 * emitted block so the executor's disclosure still teaches the real name.
 */
function isDispatchableName(name: string, toolNames: Set<string>): boolean {
  if (toolNames.has(name)) return true;
  const canonical = resolveToolNameAlias(name);
  return canonical !== null && toolNames.has(canonical);
}

// ---------------------------------------------------------------------------
// Text-level parsing + cleanup helpers for runAgentLoop.
//
// Pure text-parsing helpers that used to live at the bottom of loop.ts and
// were getting in the way of the main orchestration story. They're
// independently unit-tested (loop.test.ts exercises both), so moving
// them here doesn't change behavior — loop.ts re-exports them so
// existing import paths keep working.
//
//   - `parseTextToolCalls` handles models that emit tool calls as
//     XML, <tool_call>JSON</tool_call>, or fenced JSON instead of the
//     structured tool_use API. We accept the first pattern the model
//     uses and ignore subsequent ones to avoid mixing formats within
//     a single turn.
//
//   - `stripRepeatedContent` removes ≥200-char paragraphs the model
//     is echoing verbatim from earlier assistant messages. Keeps code
//     blocks intact (fenced content is never stripped) to avoid
//     eating legitimate code examples.
// ---------------------------------------------------------------------------

/**
 * Parse tool calls from model text output when the model doesn't use
 * structured tool_use blocks. Handles common formats:
 *   - `<function=name><parameter=key>value</parameter></function>`
 *   - `<tool_call>{"name":"...","arguments":{...}}</tool_call>`
 *   - ```` ```json\n{"name":"...","arguments":{...}}\n``` ````
 *   - bare JSON object on its own line: `{"name":"...","parameters":{...}}`
 *
 * Only the first pattern found in the text is honored — mixing
 * patterns within a single turn usually indicates a confused model,
 * and mixing them in our parser would double-dispatch the same call.
 */
/** Salvage a known tool name from a malformed tool-call blob, or null. */
function salvageToolName(raw: string, toolNames: Set<string>): string | null {
  const m = raw.match(/"(?:name|function)"\s*:\s*"(\w+)"/);
  return m && isDispatchableName(m[1], toolNames) ? m[1] : null;
}

/**
 * Split a block holding two or more top-level JSON objects separated only by
 * whitespace or commas (`{…}\n{…}`). Null when the block is anything else, so a
 * single object, or objects with prose between them, keeps its current handling.
 * A stray `}` after a complete object is skipped: qwen2.5-coder closes each call
 * with one brace too many (`{…}}}\n{…}}}`), and it is unambiguous there.
 * Exported for tests.
 */
export function splitConsecutiveObjects(body: string): string[] | null {
  const out: string[] = [];
  let i = 0;
  while (i < body.length) {
    while (i < body.length && (/[\s,]/.test(body[i]) || (body[i] === '}' && out.length > 0))) i++;
    if (i >= body.length) break;
    if (body[i] !== '{') return null;
    const end = findBalancedEnd(body, i, { dialect: 'json' });
    if (end === -1) {
      // A truncated last object still counts as one; its marker goes to repair.
      out.push(body.slice(i));
      break;
    }
    out.push(body.slice(i, end + 1));
    i = end + 1;
  }
  return out.length >= 2 ? out : null;
}

/** One object from a multi-object block as a tool call, or a malformed marker when it doesn't parse. */
function textCallFromObject(raw: string, toolNames: Set<string>, id: number): ToolUseContentBlock {
  try {
    const parsed = JSON.parse(raw);
    const name = parsed.name || parsed.tool || parsed.function?.name || parsed.function;
    const args =
      parsed.arguments || parsed.args || parsed.parameters || parsed.input || parsed.function?.arguments || {};
    if (typeof name === 'string' && isDispatchableName(name, toolNames)) {
      return { type: 'tool_use', id: `text_tc_${id}`, name, input: typeof args === 'string' ? JSON.parse(args) : args };
    }
  } catch {
    // fall through to the marker
  }
  return {
    type: 'tool_use',
    id: `text_tc_${id}`,
    name: salvageToolName(raw, toolNames)!,
    input: {},
    _malformedInputRaw: raw,
  };
}

/** Split a comma-separated argument list at top level, respecting quotes and brackets. Exported for tests. */
export function splitTopLevelArgs(s: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null; // '"', "'", or the triple forms '"""' / "'''"
  let esc = false; // previous character in a single-quoted string was an unescaped backslash
  let cur = '';
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (quote) {
      if (quote.length === 3) {
        if (s.startsWith(quote, i)) {
          cur += quote;
          i += 2;
          quote = null;
          continue;
        }
        cur += c;
        continue;
      }
      cur += c;
      // Track escapes: checking only s[i - 1] read `\\"` (an escaped backslash,
      // then the closing quote) as an escaped quote, so the string never closed
      // and swallowed the next argument.
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") {
      // Python triple-quoted string — observed live: qwen emits
      // write_file(content='''def add…''') inside a python fence.
      const triple = c.repeat(3);
      if (s.startsWith(triple, i)) {
        quote = triple;
        cur += triple;
        i += 2;
        continue;
      }
      quote = c;
      cur += c;
      continue;
    }
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') depth--;
    if (c === ',' && depth === 0) {
      parts.push(cur);
      cur = '';
      continue;
    }
    cur += c;
  }
  if (cur.trim()) parts.push(cur);
  return parts;
}

/** Coerce a raw Python-kwarg value token to a JS value (string/number/bool/null). Exported for tests. */
export function coerceArgValue(raw: string): unknown {
  const t = raw.trim();
  // Python triple-quoted literals carry their content raw (real newlines).
  // Checked before the double-quote branch, which would otherwise swallow """…""".
  if (t.length >= 6 && ((t.startsWith("'''") && t.endsWith("'''")) || (t.startsWith('"""') && t.endsWith('"""')))) {
    return t.slice(3, -3);
  }
  if (t.startsWith('"') && t.endsWith('"')) {
    // A double-quoted literal is usually a valid JSON string carrying \n / \"
    // escapes the model MEANS as newlines and quotes — write_file content
    // emitted as `content="def add(a, b):\n  return a + b"` must land on disk
    // with real newlines, not literal backslash-n. Fall back to a bare slice
    // when the literal isn't valid JSON (e.g. contains real newlines, which
    // are already what the model intended).
    try {
      return JSON.parse(t);
    } catch {
      return t.slice(1, -1);
    }
  }
  if (t.startsWith("'") && t.endsWith("'")) {
    return t.slice(1, -1);
  }
  if (t === 'true' || t === 'True') return true;
  if (t === 'false' || t === 'False') return false;
  if (t === 'null' || t === 'None') return null;
  if (/^-?\d+$/.test(t)) return parseInt(t, 10);
  if (/^-?\d*\.\d+$/.test(t)) return parseFloat(t);
  return t; // bareword — treat as a string
}

/**
 * Strip the leftover XML closing tags that Ollama's qwen3.5 parser leaves on a
 * call-expression name (#657): `read_file(path="x")\n</parameter`. Only tags
 * from the tool-call formats (`parameter`, `function`, `tool_call`, `invoke`)
 * at the very END of the name are removed, with or without the closing `>`,
 * and then a list bracket around the call (`write_file(...)]`).
 */
export function stripTrailingCallTags(rawName: string): string {
  const untagged = rawName.replace(/(?:\s*<\/?(?:parameter|function|tool_call|invoke)\b[^<>]*>?)+\s*$/i, '');
  // A list-of-calls bracket: `[write_file(...)]`, or just the closing `)]`.
  return untagged.replace(/^(\s*)\[(?=\s*[A-Za-z_]\w*\s*\()/, '$1').replace(/\)\s*\]\s*$/, ')');
}

/** First words that mark a tool NAME as a shell command line (#657). */
const SHELL_COMMAND_WORDS = new Set([
  'awk',
  'cargo',
  'cat',
  'cd',
  'cp',
  'diff',
  'echo',
  'find',
  'git',
  'go',
  'grep',
  'head',
  'jest',
  'ls',
  'make',
  'mkdir',
  'mv',
  'node',
  'npm',
  'npx',
  'pip',
  'pnpm',
  'pytest',
  'python',
  'python3',
  'rg',
  'rm',
  'sed',
  'tail',
  'touch',
  'tsc',
  'vitest',
  'wc',
  'yarn',
]);

/**
 * A specific error for a tool NAME that holds a whole call the salvage can't
 * recover (#657), or null when the name isn't one of these shapes:
 *
 *   - a call to an offered tool whose arguments can't be read, e.g. one cut
 *     off before its closing `)` -- nothing is guessed;
 *   - a shell command line, e.g. `grep -rn "x" .`, when `run_command` is
 *     offered -- it is not run as a command, the model is told how.
 *
 * Without this the model got the generic "not in the tool catalog" error and,
 * measured on qwen3.5:9b, repeated the same malformed call 140 of 159 times.
 */
export function malformedToolNameHint(rawName: string, isOffered: (name: string) => boolean): string | null {
  const name = stripTrailingCallTags(rawName).trim();
  const call = name.match(/^([A-Za-z_]\w*)\s*\(/);
  if (call && isOffered(call[1])) {
    return (
      `Your call to \`${call[1]}\` was written into the tool name, and its arguments could not be read ` +
      `from there, so it was not run. Call \`${call[1]}\` again with its arguments in the arguments ` +
      `object, not in the name.`
    );
  }
  const firstWord = name.split(/\s+/)[0];
  if (/\s/.test(name) && SHELL_COMMAND_WORDS.has(firstWord) && isOffered('run_command')) {
    return (
      `"${name}" is a shell command, not a tool name, so it was not run. To run it, call \`run_command\` ` +
      `with \`command\` set to that command line.`
    );
  }
  return null;
}

/**
 * Salvage a tool call whose NAME captured the whole call expression — e.g.
 * name=`read_file(path="src/x.ts")` with empty args. Some model runtimes
 * (notably Ollama's native qwen3.5 tool parser) occasionally fail to split the
 * function name from its arguments, and models sometimes echo the prompt's
 * `read_file(path="…")` example syntax as a literal text call. Both leave the
 * base name unresolvable ("Unknown tool") when the real intent was clear.
 *
 * Returns the base name plus arguments parsed from the parentheses — Python-style
 * kwargs (`path="x", start_line=5`) or an embedded JSON object (`{"path":"x"}`).
 * Positional-only args can't be mapped without the schema, so they yield an empty
 * input (the base name still resolves, and the tool surfaces a clear missing-arg
 * error instead of an opaque "Unknown tool"). Returns null when `rawName` is not
 * a `name(...)` call expression — real tool names are plain identifiers, so this
 * never fires on a legitimate call.
 */
export function parseMangledToolName(rawName: string): { name: string; input: Record<string, unknown> } | null {
  const m = stripTrailingCallTags(rawName).match(/^\s*([A-Za-z_]\w*)\s*\(([\s\S]*)\)\s*$/);
  if (!m) return null;
  const name = m[1];
  const argStr = m[2].trim();
  if (argStr === '') return { name, input: {} };

  // Embedded JSON object: read_file({"path":"x"})
  if (argStr.startsWith('{')) {
    try {
      const parsed = JSON.parse(argStr);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return { name, input: parsed as Record<string, unknown> };
      }
    } catch {
      // fall through to kwargs parsing
    }
  }

  const input: Record<string, unknown> = {};
  for (const part of splitTopLevelArgs(argStr)) {
    const kv = part.match(/^\s*([A-Za-z_]\w*)\s*=\s*([\s\S]+?)\s*$/);
    if (kv) input[kv[1]] = coerceArgValue(kv[2]);
  }
  return { name, input };
}

/**
 * Detect degenerate model output — token salad that must never stand as a
 * final answer (observed live: llama3.2 emitted a stream of
 * `<|reserved_special_token_1043|>…` at iteration 2 and the run accepted it
 * as done). Two conservative signatures, checked outside code fences:
 *
 *   1. ≥3 special-token literals (`<|…|>`) — real prose essentially never
 *      contains reserved-token markers.
 *   2. The same 8–64 char chunk repeated ≥10 times consecutively — a
 *      sampler loop, not an answer. The chunk must hold a letter or digit:
 *      an 80-character `----` / `====` rule or a table border repeats a
 *      punctuation chunk 10 times and is ordinary Markdown.
 *
 * Input is capped at 20KB before the repetition scan so a pathological
 * backreference can't stall the loop thread.
 */
export function isDegenerateText(text: string): boolean {
  const stripped = text.replace(/```[\s\S]*?```/g, '').slice(0, 20_000);
  const specialTokens = stripped.match(/<\|[^|<>]{1,60}\|>/g);
  if (specialTokens && specialTokens.length >= 3) return true;
  for (const m of stripped.matchAll(/([^\s]{8,64}?)\1{9,}/g)) {
    if (/[A-Za-z0-9]/.test(m[1])) return true;
  }
  return false;
}

/**
 * Span-aware variant: returns the parsed calls PLUS the text with every
 * accepted call's source span excised. The raw JSON/XML of a dispatched
 * text-form call must not remain in the assistant text — live it rendered
 * as stray JSON next to the real tool cards, and in RESTORED history
 * (text-only rehydration) the JSON stubs were most of what the user saw
 * ("outputs don't seem to be stored" — they were, drowned in call syntax).
 */
export interface TextParseOpts {
  /** Also recognize call-expression syntax emitted as prose — `write_file(path="x", content="…")`.
   *  Part of the code-as-text recovery package (`recovery.codeAsText`), default-on since v0.120. */
  callExpressions?: boolean;
  /**
   * Text this conversation's TOOLS returned (files read, pages fetched,
   * command output). A prose-form call -- a bare JSON object, a call
   * expression -- that appears verbatim in it is the model repeating what it
   * read, not calling a tool, and is not dispatched: a README or web page
   * could otherwise script the agent by containing the call.
   */
  echoSource?: string;
}

/** Whitespace-insensitive, for comparing a parsed call with tool output. */
function squash(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** True when `s` parses as JSON. */
function isJson(s: string): boolean {
  try {
    JSON.parse(s);
    return true;
  } catch {
    return false;
  }
}

function isEchoed(raw: string, opts?: TextParseOpts): boolean {
  if (!opts?.echoSource) return false;
  const needle = squash(raw);
  return needle.length >= 12 && squash(opts.echoSource).includes(needle);
}

export function parseTextToolCallsCleaned(
  text: string,
  tools: ToolDefinition[],
  opts?: TextParseOpts,
): { calls: ToolUseContentBlock[]; cleanedText: string } {
  const spans: Array<[number, number]> = [];
  const calls = parseTextToolCallsInternal(text, tools, spans, opts);
  if (spans.length === 0) return { calls, cleanedText: text };
  spans.sort((a, b) => a[0] - b[0]);
  let cleaned = '';
  let cursor = 0;
  for (const [start, end] of spans) {
    if (start < cursor) continue; // overlapping span already excised
    cleaned += text.slice(cursor, start);
    cursor = end;
  }
  cleaned += text.slice(cursor);
  return { calls, cleanedText: cleaned.replace(/\n{3,}/g, '\n\n').trim() };
}

export function parseTextToolCalls(text: string, tools: ToolDefinition[], opts?: TextParseOpts): ToolUseContentBlock[] {
  return parseTextToolCallsInternal(text, tools, undefined, opts);
}

function parseTextToolCallsInternal(
  text: string,
  tools: ToolDefinition[],
  spans?: Array<[number, number]>,
  opts?: TextParseOpts,
): ToolUseContentBlock[] {
  const toolNames = new Set(tools.map((t) => t.name));
  const results: ToolUseContentBlock[] = [];
  let idCounter = 0;

  // Single combined regex matches the first three patterns in one pass.
  // Groups: (1) function=name, (2) function body,
  //         (3) tool_call body, (4) json code fence body.
  // Bare JSON (pattern 4) is extracted separately with brace-depth
  // tracking because the lazy [\s\S]*?\} regex terminates at the first
  // closing brace, chopping off nested argument objects.
  // The fence body may not contain a fence: a lazy `[\s\S]*?` ran from an
  // unclosed `{` in one fence, past its closing ```, into the next fence.
  const combined =
    /<function=(\w+)>([\s\S]*?)<\/function>|<tool_call>\s*([\s\S]*?)\s*<\/tool_call>|```(?:json)?\s*\n?\s*(\{(?:(?!```)[\s\S])*?\})\s*\n?\s*```/g;

  // The format of the first match that produced a call; later matches in
  // other formats are the same calls restated. Latching on the first MATCH
  // instead let an unrelated JSON fence (a config example) latch 'json' and
  // drop every real <tool_call> after it.
  let firstType: 'fn' | 'tc' | 'json' | 'bare' | null = null;
  let match;

  while ((match = combined.exec(text)) !== null) {
    // Pattern 1: <function=name><parameter=key>value</parameter></function>
    if (match[1] !== undefined) {
      if (firstType !== null && firstType !== 'fn') continue;
      const name = match[1];
      if (!isDispatchableName(name, toolNames)) continue;
      const body = match[2];
      const input: Record<string, unknown> = {};
      const paramPattern = /<parameter=(\w+)>([\s\S]*?)<\/parameter>/g;
      let pm;
      while ((pm = paramPattern.exec(body)) !== null) {
        // ML-64 (#164): not trim() -- whitespace in code values is content.
        input[pm[1]] = xmlParameterValue(pm[2]);
      }
      firstType = 'fn';
      spans?.push([match.index, match.index + match[0].length]);
      results.push({ type: 'tool_use', id: `text_tc_${idCounter++}`, name, input });
    }
    // Pattern 2: <tool_call>JSON</tool_call>
    else if (match[3] !== undefined) {
      if (firstType !== null && firstType !== 'tc') continue;
      let body = match[3];
      let end = match.index + match[0].length;
      // ML-61 (#164): content that contains `</tool_call>` itself (a model
      // writing a parser, or docs) ended the lazy match early, and repair then
      // closed the prefix and wrote it. When the body does not parse and its
      // object, scanned string-aware, closes past that terminator right before
      // another one, take the whole object instead -- only when it is valid
      // JSON or repairable without closing anything, so two separate calls,
      // the first malformed, are never fused into one.
      const bodyStart = match.index + match[0].indexOf(body, '<tool_call>'.length);
      if (body.startsWith('{') && !isJson(body)) {
        const close = findBalancedEnd(text, bodyStart, { dialect: 'json' });
        const after = close > bodyStart + body.length ? /^\s*<\/tool_call>/.exec(text.slice(close + 1)) : null;
        const whole = after ? text.slice(bodyStart, close + 1) : '';
        if (after && (isJson(whole) || tryJsonRepair(whole, { closeTruncated: false }) !== null)) {
          body = whole;
          end = close + 1 + after[0].length;
          combined.lastIndex = end;
        }
      }
      try {
        const parsed = JSON.parse(body);
        // A model batching calls puts an ARRAY of them in one tag; reading
        // .name off the array dropped them all.
        let produced = false;
        for (const item of Array.isArray(parsed) ? parsed : [parsed]) {
          // ML-63 (#164): an array entry can itself be a JSON-encoded call
          // string; it was skipped. One that does not decode stays skipped.
          let entry = item;
          if (typeof item === 'string' && Array.isArray(parsed)) {
            try {
              entry = JSON.parse(item);
            } catch {
              continue;
            }
          }
          const name = entry?.name || entry?.tool || entry?.function?.name;
          const args = entry?.arguments || entry?.args || entry?.function?.arguments || entry?.parameters || {};
          if (name && isDispatchableName(name, toolNames)) {
            let input;
            try {
              input = typeof args === 'string' ? JSON.parse(args) : args;
            } catch (err) {
              if (!Array.isArray(parsed)) throw err;
              // ML-63 (#164): one entry's string arguments not parsing (raw
              // newlines, typically) threw past the calls already pushed, and
              // the catch below re-emitted the FIRST call as a malformed marker
              // that repair turned into a second copy of it. Mark only this entry.
              results.push({
                type: 'tool_use',
                id: `text_tc_${idCounter++}`,
                name,
                input: {},
                _malformedInputRaw: args,
              });
              produced = true;
              continue;
            }
            results.push({ type: 'tool_use', id: `text_tc_${idCounter++}`, name, input });
            produced = true;
          }
        }
        if (produced) {
          firstType = 'tc';
          spans?.push([match.index, end]);
        }
      } catch {
        // Malformed JSON: don't silently drop — emit a marker so the
        // constrained-repair layer can recover it (A5).
        const name = salvageToolName(body, toolNames);
        if (name) {
          firstType = 'tc';
          results.push({
            type: 'tool_use',
            id: `text_tc_${idCounter++}`,
            name,
            input: {},
            _malformedInputRaw: body,
          });
        }
      }
    }
    // Pattern 3: ```json\n{...}\n```
    else if (match[4] !== undefined) {
      if (firstType !== null && firstType !== 'json') continue;
      try {
        const parsed = JSON.parse(match[4]);
        const name = parsed.name || parsed.tool || parsed.function;
        const args = parsed.arguments || parsed.args || parsed.parameters || parsed.input || {};
        if (name && typeof name === 'string' && isDispatchableName(name, toolNames)) {
          const input = typeof args === 'string' ? JSON.parse(args) : args;
          firstType = 'json';
          spans?.push([match.index, match.index + match[0].length]);
          results.push({ type: 'tool_use', id: `text_tc_${idCounter++}`, name, input });
        }
      } catch {
        // #244: qwen2.5-coder writes several calls as back-to-back objects in
        // one fence. The block isn't one JSON value, so it became one malformed
        // call and repair kept only the first object. Dispatch each object that
        // names a tool, in order; one that doesn't parse gets its own marker.
        const objects = splitConsecutiveObjects(match[4]);
        const named = objects?.filter((o) => salvageToolName(o, toolNames) !== null) ?? [];
        if (objects && named.length >= 2) {
          firstType = 'json';
          spans?.push([match.index, match.index + match[0].length]);
          for (const o of named) results.push(textCallFromObject(o, toolNames, idCounter++));
          continue;
        }
        const name = salvageToolName(match[4], toolNames);
        if (name) {
          firstType = 'json';
          results.push({
            type: 'tool_use',
            id: `text_tc_${idCounter++}`,
            name,
            input: {},
            _malformedInputRaw: match[4],
          });
        }
      }
    }
  }

  // Pattern 4: bare JSON object on its own line — {"name":"...","parameters":{...}}
  // Some Ollama models emit tool calls this way without any wrapper tags or fences.
  // Handled separately with brace-depth tracking so nested argument objects
  // (e.g. {"name":"x","arguments":{"key":"val"}}) are extracted correctly —
  // a lazy regex terminates at the first } and chops off the inner object.
  if (firstType === null) {
    // Seed from EVERY `{` that opens a quoted key — not just line-anchored ones.
    //
    // The old seed was `/(?:^|\n)\{/`: an object had to start a line. Live
    // v0.119 dogfood, qwen2.5-coder:7b emitted a perfectly valid call glued to
    // the closing fence of the previous one:
    //
    //     ```{"name": "edit_file", "arguments": {"path":"src/greeter.ts", …}}
    //
    // That `{` sits mid-line, so the scanner never found it. salvageToolName
    // then recovered the NAME from the raw text and the repair layer produced
    // `edit_file({})` — empty arguments. The model's edit was correct and
    // complete; SideCar threw the arguments away, bounced it on schema
    // validation, and the model eventually apologized and gave up on a task it
    // had actually solved. A brace-followed-by-a-quoted-key is the right seed:
    // the `"name"` requirement and dispatchable-name check below reject the
    // false positives (nested argument objects don't carry a tool name).
    const starts: number[] = [];
    const objectStart = /\{(?=\s*")/g;
    let lsMatch;
    while ((lsMatch = objectStart.exec(text)) !== null) {
      starts.push(lsMatch.index);
    }
    const seen = new Set<number>();
    // End index (exclusive) of the last object we consumed. Seeds inside it are
    // that object's own nested argument objects, never separate tool calls —
    // skipping them keeps the broader seed from double-parsing a single call.
    let consumedUntil = -1;
    while (starts.length > 0) {
      const start = starts.shift()!;
      if (seen.has(start) || start < consumedUntil) continue;
      seen.add(start);
      // Shared string-aware scanner (agent/delimiters.ts): a naive depth count
      // ran off on braces inside argument VALUES — the commonest call there is,
      // a code edit — discarding the arguments and dispatching edit_file({}).
      const end = findBalancedEnd(text, start, { dialect: 'json' });
      if (end === -1) {
        // Truncated emission — the object never closes (observed live:
        // llama3.2 emitted an OpenAI-function-shaped call missing its final
        // brace). Don't silently drop it: salvage the tool name and emit the
        // malformed-input marker so constrained repair gets a shot.
        const truncated = text.slice(start);
        if (truncated.includes('"name"')) {
          const name = salvageToolName(truncated, toolNames);
          if (name) {
            firstType = 'bare';
            results.push({
              type: 'tool_use',
              id: `text_tc_${idCounter++}`,
              name,
              input: {},
              _malformedInputRaw: truncated,
            });
            // The object never closed, so everything after it is part of THIS
            // truncated call — including any nested object that happens to be
            // well-formed. Consume to the end so it isn't parsed as a second call.
            consumedUntil = text.length;
          }
        }
        continue;
      }
      // Another object fused directly onto this one — scan it too.
      if (text[end + 1] === '{') starts.push(end + 1);
      const candidate = text.slice(start, end + 1);
      // Must contain "name" key to avoid grabbing every JSON blob.
      if (!candidate.includes('"name"')) continue;
      try {
        const parsed = JSON.parse(candidate);
        // OpenAI function-call shape nests both fields one level down:
        // {"type":"function","function":{"name":"…","parameters":{…}}}
        const name = parsed.name || parsed.function?.name;
        const args =
          parsed.arguments ||
          parsed.args ||
          parsed.parameters ||
          parsed.input ||
          parsed.function?.arguments ||
          parsed.function?.parameters ||
          {};
        if (name && typeof name === 'string' && isDispatchableName(name, toolNames) && !isEchoed(candidate, opts)) {
          firstType = 'bare';
          const input = typeof args === 'string' ? JSON.parse(args) : args;
          spans?.push([start, end + 1]);
          consumedUntil = end + 1;
          results.push({ type: 'tool_use', id: `text_tc_${idCounter++}`, name, input });
        }
      } catch {
        const name = isEchoed(candidate, opts) ? null : salvageToolName(candidate, toolNames);
        if (name) {
          firstType = 'bare';
          results.push({
            type: 'tool_use',
            id: `text_tc_${idCounter++}`,
            name,
            input: {},
            _malformedInputRaw: candidate,
          });
        }
      }
    }
  }

  // Pattern 5 (opt-in, lowest priority): call-expression syntax as prose —
  // `write_file(path="calculator.py", content="def add…")`. This is EXACTLY the
  // shape the code-as-text reprompt elicits from qwen2.5-coder:7b (observed
  // live on the calculator session: told "emit the tool call", it printed the
  // complete, correct call in backticks — and the turn was discarded as text).
  // Only fires when every other pattern found nothing: it is a rescue for an
  // otherwise text-only turn, same family as paramRemap / toolNameAlias.
  if (firstType === null && results.length === 0 && opts?.callExpressions) {
    for (const call of parseCallExpressions(text, toolNames)) {
      if (isEchoed(text.slice(call.span[0], call.span[1]).replace(/^`|`$/g, ''), opts)) continue;
      spans?.push(call.span);
      results.push({ type: 'tool_use', id: `text_tc_${idCounter++}`, name: call.name, input: call.input });
    }
  }

  return results;
}

/** Fence languages that denote source code, where call syntax is ordinary code
 *  (`calculator.divide(10, 2)`) rather than an intended tool call. Kwarg-form +
 *  known-name checks already reject most of it; skipping these fences removes
 *  the rest. sh/json/unlabelled fences stay scannable — models put calls there. */
const SOURCE_FENCE_LANGS = new Set([
  'javascript',
  'js',
  'jsx',
  'typescript',
  'ts',
  'tsx',
  'python',
  'py',
  'go',
  'rust',
  'rs',
  'java',
  'c',
  'cpp',
  'c++',
  'csharp',
  'cs',
  'ruby',
  'rb',
  'php',
  'swift',
  'kotlin',
  'scala',
]);

/** Max call expressions accepted from one turn — a plan of a few steps is
 *  intent; dozens of matches is a document, not a call list. */
const MAX_CALL_EXPRESSIONS = 5;

// Quoted-call detection (#244). A call expression in PROSE is often the model
// citing a call it already made, or one it might make, not making one. Replayed
// over 25,100 recorded eval turns, most prose-context dispatches were evidence
// lists after the work was done (gemma4:31b: "`read_file(path=…)` confirms the
// function is now `sum`"), offers ("I can call `list_directory(…)`"), and
// examples ("For example, I could: 1. … (`get_diagnostics(…)`)"). Each one
// dispatched anyway, and on a finished run it kept the loop going. Calls inside a
// fence are left alone: a call alone in a code block is how models that write
// calls as code (qwen2.5-coder) actually call.

/** A result verb as the first word after the call, or after a colon/arrow: "`read_file(…)` confirms …", "`x(…)`: Returned …". */
const RESULT_AFTER_RE =
  /^[`*]*\s*(?:[:→]\s*|\s)(?:\*\*)?(?:the\s+\w+\s+)?(?:output\s+)?(?:confirm(?:s|ed|ing)?|show(?:s|ed|ing)?|return(?:s|ed|ing)?|report(?:s|ed)|reveal(?:s|ed)|found|exited|passed|failed|prov(?:es|ed|ing)|indicat(?:es|ed))\b/i;
/**
 * An outcome rather than a purpose. After a colon: "`get_diagnostics(…)`: No
 * diagnostics reported." After an arrow, anything: "`read_file(…)` → Exposes
 * `start()`". A plan step names its purpose with a dash ("— find the line").
 */
const OUTCOME_AFTER_COLON_RE =
  /^[`*]*\s*(?:→|:\s*(?:\*\*)?(?:no\s+(?:diagnostics|results|errors|output|matches)|passed|failed|ok\b|clean\b|\d+\s+(?:passed|failed|errors?)))/i;
/** Past-call, offer, example or citation phrasing before the call on the same line. */
const QUOTED_BEFORE_RE =
  /\b(?:I\s+(?:did|have|had|previously|already|just)?\s*(?:call(?:ed)?|ran|used|verified|checked)\b|(?:by|after|when)\s+calling\b|I\s+(?:can|could|would|might)\b|(?:you|we)\s+(?:can|could)\b|e\.g\.|for example\b|citations?\b\W*:)|\b(?:Ran|Checked|Called|in|from)\s*[`*]*$/i;
/** A list header that introduces evidence or examples, not steps to take now. */
const QUOTED_LIST_HEADER_RE =
  /\b(?:for example|e\.g\.|I could|I can|evidence|verification|verified|tool (?:outputs|results)|following (?:checks|tools|tool outputs|results)|attempted to verify|as (?:shown|verified)|I have run)\b/i;
const LIST_ITEM_RE = /^\s*(?:[-*•]|\d+\.)\s/;

/** True when the call at [start, end) is quoted in prose rather than made. Exported for tests. */
export function isQuotedCall(text: string, start: number, end: number): boolean {
  const lineStart = text.lastIndexOf('\n', start - 1) + 1;
  const nl = text.indexOf('\n', end);
  const lineEnd = nl === -1 ? text.length : nl;
  const before = text.slice(lineStart, start);
  const after = text.slice(end, lineEnd);
  if (RESULT_AFTER_RE.test(after) || OUTCOME_AFTER_COLON_RE.test(after)) return true;
  if (QUOTED_BEFORE_RE.test(before)) return true;
  if (after.trimEnd().endsWith('?')) return true;
  if (!LIST_ITEM_RE.test(text.slice(lineStart, lineEnd))) return false;
  // The header is the nearest line above that is not a list item, a blank line,
  // or an indented continuation of one.
  const lines = text.slice(0, lineStart).split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    if (l.trim() === '' || LIST_ITEM_RE.test(l) || /^\s{2,}\S/.test(l)) continue;
    return QUOTED_LIST_HEADER_RE.test(l);
  }
  return false;
}

/** End index of the `)` closing the paren opened at `openParen`, honoring
 *  quoted strings (double/single, backslash escapes). -1 when unterminated. */
function findCallParenEnd(text: string, openParen: number): number {
  let depth = 0;
  let quote: string | null = null; // single char, or a 3-char triple-quote token
  const limit = Math.min(text.length, openParen + 50_000);
  for (let i = openParen; i < limit; i++) {
    const c = text[i];
    if (quote) {
      if (quote.length === 3) {
        if (text.startsWith(quote, i)) {
          i += 2;
          quote = null;
        }
        continue;
      }
      if (c === '\\')
        i++; // skip the escaped char
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'") {
      const triple = c.repeat(3);
      if (text.startsWith(triple, i)) {
        quote = triple;
        i += 2;
      } else {
        quote = c;
      }
    } else if (c === '(') depth++;
    else if (c === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Extract tool calls written as call expressions in prose. Requirements that
 * keep prose mentions from dispatching: the name must be a dispatchable tool,
 * not attribute access (`x.read_file(…)` is code, not a call), every argument
 * must be kwarg-form (`key=value` — positional calls are code or hand-waving),
 * at least one kwarg must be present, and source-language fences are skipped
 * entirely. Duplicate name+args pairs collapse to one call (models often print
 * the call once as narration and once as "let's proceed").
 */
export function parseCallExpressions(
  text: string,
  toolNames: Set<string>,
): Array<{ name: string; input: Record<string, unknown>; span: [number, number] }> {
  // Spans of source-language fenced blocks — candidates inside are skipped,
  // UNLESS the fence body itself begins with a known tool call: models that
  // think in Python put the call inside a ```python fence (observed live:
  // ```python\nwrite_file(path="calculator.py", content='''…''')```). Real
  // source files do not open with a tool-call expression, so a fence whose
  // first statement is one is a call carrier, not code to protect.
  const excluded: Array<[number, number]> = [];
  const fence = /```([\w+#]*)\s*\n([\s\S]*?)(?:```|$)/g;
  let fm: RegExpExecArray | null;
  while ((fm = fence.exec(text)) !== null) {
    if (!SOURCE_FENCE_LANGS.has(fm[1].toLowerCase())) continue;
    const opener = /^\s*([A-Za-z_]\w*)\s*\(/.exec(fm[2]);
    if (opener && isDispatchableName(opener[1], toolNames)) continue;
    excluded.push([fm.index, fm.index + fm[0].length]);
  }
  const inExcluded = (i: number) => excluded.some(([s, e]) => i >= s && i < e);
  const fenced: Array<[number, number]> = [];
  for (const f of text.matchAll(/```[\s\S]*?(?:```|$)/g)) fenced.push([f.index, f.index + f[0].length]);
  const inFence = (i: number) => fenced.some(([s, e]) => i >= s && i < e);

  const out: Array<{ name: string; input: Record<string, unknown>; span: [number, number] }> = [];
  const seen = new Set<string>();
  const candidate = /\b([A-Za-z_]\w*)\s*\(/g;
  let m: RegExpExecArray | null;
  while ((m = candidate.exec(text)) !== null && out.length < MAX_CALL_EXPRESSIONS) {
    const name = m[1];
    const nameStart = m.index;
    if (inExcluded(nameStart)) continue;
    if (nameStart > 0 && (text[nameStart - 1] === '.' || /\w/.test(text[nameStart - 1]))) continue; // attribute access
    if (!isDispatchableName(name, toolNames)) continue;
    const openParen = m.index + m[0].length - 1;
    const closeParen = findCallParenEnd(text, openParen);
    if (closeParen === -1) continue;
    const inner = text.slice(openParen + 1, closeParen);
    // Every top-level argument must be kwarg-form; bail on positional/empty.
    const parts = splitTopLevelArgs(inner);
    if (parts.length === 0 || !parts.every((p) => /^\s*[A-Za-z_]\w*\s*=/.test(p))) continue;
    const parsed = parseMangledToolName(text.slice(nameStart, closeParen + 1));
    if (!parsed || Object.keys(parsed.input).length === 0) continue;
    // Placeholder echo: a model answering the code-as-text reprompt sometimes
    // copies its call template verbatim, placeholder included — observed live:
    // write_file(content="<the COMPLETE file — everything already in it PLUS
    // your new code>"). An angle-bracketed value is a template slot, not an
    // argument; dispatching it wrote garbage that only the syntax guard caught.
    const hasPlaceholderArg = Object.values(parsed.input).some(
      (v) => typeof v === 'string' && /^<[^<>]*>$/.test(v.trim()),
    );
    if (hasPlaceholderArg) continue;
    if (!inFence(nameStart) && isQuotedCall(text, nameStart, closeParen + 1)) continue;
    const key = `${parsed.name}:${JSON.stringify(parsed.input)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    // Strip wrapping backticks along with the call so no stray ` survives.
    let s: number = nameStart;
    let e: number = closeParen + 1;
    if (text[s - 1] === '`' && text[e] === '`') {
      s--;
      e++;
    }
    out.push({ name: parsed.name, input: parsed.input, span: [s, e] });
    candidate.lastIndex = closeParen + 1;
  }
  return out;
}

/** Tool-use id prefix of a write_file the loop synthesized from a printed fence. */
export const FENCE_WRITE_ID_PREFIX = 'fence_write_';

/** Tool-use id prefix of a call salvaged from a fake `<tool_output>` block (#337). */
export const FAKE_OUTPUT_ID_PREFIX = 'fake_output_';

/** Tools whose fake "result" is salvaged as the call it describes. Read-shaped fakes carry invented content, not a call. */
const SALVAGEABLE_FAKE_OUTPUT = new Set(['edit_file', 'write_file']);
const FAKE_OUTPUT_OPEN = /<tool_output tool="(\w+)">\s*/g;

/**
 * The calls a text-form model wrote as fake tool RESULTS (#337). qwen2.5-coder
 * often stops calling tools and narrates the rest of the session itself:
 *
 *   <tool_response><tool_output tool="edit_file">
 *   {"path":"src/math.ts","search":"return a - b;","replace":"return a + b;"}
 *   </tool_response>
 *
 * The body is exactly the call it meant to make, but nothing ran and the file
 * was never changed. In the 2026-10-26 qwen agent eval, 22 of 91 failed trials
 * did this against 2 of 146 passed ones, and applying the salvaged calls would
 * have passed the file checks of 14 failed trials.
 *
 * A real edit_file/write_file result is "File edited: …" text, never a JSON
 * object of arguments, so quoting an earlier result cannot match. The body is
 * the JSON object right after the opening tag, found by a string-aware scan:
 * the model often closes with `</tool_response>` and no `</tool_output>`. Only
 * an offered tool, and only when every required argument is present.
 */
export function salvageFakeToolOutputCalls(text: string, tools: ToolDefinition[]): ToolUseContentBlock[] {
  const offered = new Map(tools.map((t) => [t.name, t]));
  const out: ToolUseContentBlock[] = [];
  for (const m of text.matchAll(FAKE_OUTPUT_OPEN)) {
    const def = offered.get(m[1]);
    if (!def || !SALVAGEABLE_FAKE_OUTPUT.has(def.name)) continue;
    const at = m.index! + m[0].length;
    if (text[at] !== '{') continue;
    const end = findBalancedEnd(text, at, { dialect: 'json' });
    if (end === -1) continue;
    let input: unknown;
    try {
      input = JSON.parse(text.slice(at, end + 1));
    } catch {
      continue;
    }
    if (!input || typeof input !== 'object' || Array.isArray(input)) continue;
    const args = input as Record<string, unknown>;
    if (!(def.input_schema.required ?? []).every((k) => k in args)) continue;
    out.push({ type: 'tool_use', id: `${FAKE_OUTPUT_ID_PREFIX}${out.length}`, name: def.name, input: args });
  }
  return out;
}

/** Fence language ↔ file extension sanity map for the fence-write synthesizer. */
const LANG_TO_EXTS: Record<string, string[]> = {
  python: ['py'],
  py: ['py'],
  javascript: ['js', 'mjs', 'cjs', 'jsx'],
  js: ['js', 'mjs', 'cjs', 'jsx'],
  typescript: ['ts', 'tsx'],
  ts: ['ts', 'tsx'],
  go: ['go'],
  rust: ['rs'],
  rs: ['rs'],
  ruby: ['rb'],
  rb: ['rb'],
  java: ['java'],
};

/** Workspace-file references (same shape as actionReprompt's FILE_PATH_RE, global). */
// ML-67 (#164): `\` is a separator too. Without it a Windows path such as
// `src\pkg\mod.py` matched only its basename, and the fence write created a
// new `mod.py` at the workspace root. userFileRefs hands matches back with `/`
// separators, so `src\a.py` and `src/a.py` count as one target.
const FILE_REF_RE = /\b[\w./\\-]*\w+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|cpp|c|rb|sh|yaml|yml|json|toml)\b/g;

/** The distinct workspace-file references in `userText`, `/`-separated, minus library names. */
function userFileRefs(userText: string): string[] {
  const refs = (userText.match(FILE_REF_RE) ?? []).map((ref) => ref.replace(/\\/g, '/'));
  return [...new Set(refs)].filter((ref) => !isLibraryName(ref));
}

const CONFLICT_MARKER = /^[ \t]*(?:<{4,}|={4,}|>{4,})/m;

/**
 * A printed block that DESCRIBES a change instead of holding code: merge-
 * conflict markers (`<<<<` old `====` new `>>>>`, which gemma4:31b prints as
 * its edit summary), a unified diff, or a +/- block. Never file content, so
 * never written (2026-10-15 release eval: it was, as a fence write).
 */
export function isChangeNotation(body: string): boolean {
  if (CONFLICT_MARKER.test(body) || /^@@ /m.test(body)) return true;
  const lines = body.split('\n').filter((l) => l.trim() !== '');
  return (
    lines.length > 0 &&
    lines.some((l) => l.startsWith('-')) &&
    lines.some((l) => l.startsWith('+')) &&
    lines.every((l) => /^[-+ ]/.test(l))
  );
}

/** The code a printed block shows as the RESULT: the new side of change notation, otherwise the block itself. */
export function newSideOf(body: string): string {
  if (!isChangeNotation(body)) return body;
  const out: string[] = [];
  if (CONFLICT_MARKER.test(body)) {
    // Conflict markers: keep what is outside them and the side after `====`.
    let side: 'out' | 'old' | 'new' = 'out';
    for (const line of body.split('\n')) {
      if (/^[ \t]*<{4,}/.test(line)) side = 'old';
      else if (/^[ \t]*={4,}/.test(line)) side = 'new';
      else if (/^[ \t]*>{4,}/.test(line)) side = 'out';
      else if (side !== 'old') out.push(line);
    }
  } else {
    // A diff: drop headers and removed lines; added and context lines lose their one-character marker.
    for (const line of body.split('\n')) {
      if (/^(?:@@ |\+\+\+|---)/.test(line) || line.startsWith('-')) continue;
      out.push(line.startsWith('+') || line.startsWith(' ') ? line.slice(1) : line);
    }
  }
  return out.join('\n');
}

/**
 * The code a text-only turn printed for the one file the user named: the
 * largest source fence's new side (newSideOf), or null. Used to tell a turn
 * that SHOWS finished work (its code is already in the file) from one that
 * failed to save it -- see loop/fenceWrite.ts.
 */
export function printedCodeTarget(text: string, userText: string): { path: string; code: string } | null {
  const refs = userFileRefs(userText);
  if (refs.length !== 1) return null;
  let best = '';
  const fence = /```([\w+#]*)\s*\n([\s\S]*?)```/g;
  for (let m = fence.exec(text); m !== null; m = fence.exec(text)) {
    if (!SOURCE_FENCE_LANGS.has(m[1].toLowerCase())) continue;
    if (m[2].length > best.length) best = m[2];
  }
  const code = newSideOf(best);
  return code.trim() === '' ? null : { path: refs[0], code };
}

/** Real-code heuristic shared with unappliedEdit: a keyword/operator plus ≥2 lines. */
const FENCE_CODE_STRUCTURE = /\b(function|const|let|var|def|class|return|import|export|if|for|while)\b|=>|[;{}]/;

/**
 * Synthesize the write_file call a code-as-text turn described but never made.
 *
 * The campaign corpus (30 qwen pairs, 2026-07-21): 20/27 on-arm failures die
 * on a turn whose text contains the COMPLETE, CORRECT target file in a
 * ```python fence plus "now let's write this to the file" — and zero tool
 * calls. Reprompting converts that shape ~10% of the time; using the fence
 * directly converts it deterministically. Fires only when the intent is
 * unambiguous:
 *   - the user's message names exactly ONE workspace file, and
 *   - the turn has an edit-shaped source fence (largest one wins), and
 *   - the fence language agrees with the file's extension (when both known).
 * The synthesized write still passes every write_file guard (syntax gate,
 * verify-before-rewrite, enforce-edit locks), and one more that applies only to
 * it: content missing a definition the file already has is refused. A fence is
 * often just the new function ("add multiply to calculator.py"), and it parses
 * fine, so the syntax gate alone wrote it over the whole file.
 */
export function synthesizeFenceWrite(
  text: string,
  userText: string,
  toolNames: Set<string>,
): { name: 'write_file'; input: { path: string; content: string } } | null {
  if (!toolNames.has('write_file')) return null;
  const refs = userFileRefs(userText);
  if (refs.length !== 1) return null; // zero or ambiguous targets — do not guess
  const path = refs[0];
  const ext = path.slice(path.lastIndexOf('.') + 1).toLowerCase();

  let best: { lang: string; body: string } | null = null;
  const fence = /```([\w+#]*)\s*\n([\s\S]*?)```/g;
  let m: RegExpExecArray | null;
  while ((m = fence.exec(text)) !== null) {
    const lang = m[1].toLowerCase();
    const body = m[2];
    if (!SOURCE_FENCE_LANGS.has(lang)) continue;
    if (isChangeNotation(body)) continue; // a described change is not file content
    const lines = body.split('\n').filter((l) => l.trim().length > 0);
    if (lines.length < 2 || !FENCE_CODE_STRUCTURE.test(body)) continue; // not edit-shaped
    if (/^\s*[A-Za-z_]\w*\s*\(/.test(body)) continue; // call carrier — pattern 5's job
    const exts = LANG_TO_EXTS[lang];
    if (exts && !exts.includes(ext)) continue; // fence/target language mismatch
    if (contentImportsTarget(body, path)) continue; // a consumer of the target is not the target
    if (!contentFitsTestTarget(body, path)) continue; // module code is not a test file
    if (!best || body.length > best.body.length) best = { lang, body };
  }
  if (!best) return null;
  return { name: 'write_file', input: { path, content: best.body.replace(/\s+$/, '') + '\n' } };
}

/**
 * True when `body` imports the module `path` names — `from calculator import…`
 * / `import calculator` / `require('./calculator')` for calculator.py. Content
 * that CONSUMES the target file cannot BE the target file. Observed live
 * (probe r1, 2026-07-21): asked to extend calculator.py, the model printed the
 * unittest file it planned to write NEXT, and the synthesizer wrote test code
 * over the calculator module — a clean parse, a clean extension match, and a
 * clobbered file. This is the check that stops it.
 */
/**
 * When the target is a test file (`test_X.*` / `X.test.*` / `X_test.*`), the
 * fence must LOOK like tests — a test definition, an assertion, or a reference
 * to the module under test. The mirror of contentImportsTarget: observed live
 * (campaign 3, ministral r1-on), asked to write test_calculator.py the model
 * printed the CALCULATOR MODULE in its fence and the synthesizer wrote module
 * code into the test file. Non-test targets always pass this check.
 */
function contentFitsTestTarget(body: string, targetPath: string): boolean {
  const base = (targetPath.split('/').pop() ?? targetPath).toLowerCase();
  const m = /^test[_-](.+)\.\w+$|^(.+?)[._-]tests?\.\w+$/.exec(base);
  if (!m) return true; // not a test file — no constraint
  const subject = (m[1] ?? m[2] ?? '').replace(/\.\w+$/, '');
  if (/\b(?:def\s+test|it\(|test\(|describe\(|assert|unittest|TestCase|expect\()/i.test(body)) return true;
  return subject.length > 0 && body.toLowerCase().includes(subject);
}

function contentImportsTarget(body: string, targetPath: string): boolean {
  const base = targetPath.split('/').pop() ?? targetPath;
  const mod = base.slice(0, base.lastIndexOf('.') === -1 ? undefined : base.lastIndexOf('.'));
  if (!mod) return false;
  const esc = mod.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(
    `^\\s*(?:from\\s+${esc}\\b|import\\s+${esc}\\b)|require\\(['"]\\.?/?${esc}['"]\\)|from\\s+['"]\\.?/?${esc}(?:\\.js)?['"]`,
    'm',
  ).test(body);
}

/**
 * Strip blocks of text that the model is repeating verbatim from
 * earlier assistant messages in the conversation. Prevents the
 * model from echoing stale content (commit summaries, status
 * updates) that got stuck in conversation history.
 *
 * Only strips blocks of 200+ characters to avoid false positives on
 * short boilerplate. Skips content inside code blocks (``` fences)
 * so legitimate code examples never get eaten.
 */
export function stripRepeatedContent(text: string, messages: ChatMessage[]): string {
  const seenParagraphs = new Set<string>();
  for (const msg of messages) {
    if (msg.role !== 'assistant') continue;
    const texts: string[] = [];
    if (typeof msg.content === 'string') {
      texts.push(msg.content);
    } else if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block.type === 'text' && block.text) {
          texts.push(block.text);
        }
      }
    }
    for (const t of texts) {
      for (const paragraph of t.split(/\n\n+/)) {
        const trimmed = paragraph.trim();
        if (trimmed.length >= 200) {
          seenParagraphs.add(trimmed);
        }
      }
    }
  }

  if (seenParagraphs.size === 0) return text;

  // Split the new text into paragraphs, preserving code blocks intact.
  const parts: string[] = [];
  const codeBlockRegex = /```[\s\S]*?```/g;
  let lastEnd = 0;
  let cbMatch;
  while ((cbMatch = codeBlockRegex.exec(text)) !== null) {
    if (cbMatch.index > lastEnd) {
      parts.push(text.slice(lastEnd, cbMatch.index));
    }
    parts.push('\0CB\0' + cbMatch[0]);
    lastEnd = cbMatch.index + cbMatch[0].length;
  }
  if (lastEnd < text.length) {
    parts.push(text.slice(lastEnd));
  }

  const filtered: string[] = [];
  for (const part of parts) {
    if (part.startsWith('\0CB\0')) {
      filtered.push(part.slice(4));
      continue;
    }
    const paragraphs = part.split(/\n\n+/);
    const kept = paragraphs.filter((p) => !seenParagraphs.has(p.trim()));
    filtered.push(kept.join('\n\n'));
  }

  return filtered
    .join('')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
