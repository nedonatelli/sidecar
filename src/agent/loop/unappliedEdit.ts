import type { ChatMessage, ToolResultContentBlock, ToolUseContentBlock } from '../../ollama/types.js';
import type { AgentCallbacks } from '../loop.js';
import type { LoopState } from './state.js';
import { fileToolName } from '../tools/toolOutcome.js';
import { injectNudge } from './nudge.js';
import { fenceAlreadyInFile } from './fenceWrite.js';

// ---------------------------------------------------------------------------
// Unapplied-edit nudge — post-turn policy (mirror of isolateRewrite).
//
// A weak model often writes a corrected function/file as a fenced ```code block
// in its prose, then tries to verify it (re-runs the script, re-reads the file)
// WITHOUT ever calling edit_file / write_file — so the file never changed and it
// loops on the identical failure until cycle detection bails. Observed live on
// `run-fix-iteration-cycle`: the model emitted the fixed `stats.js` in a
// ```javascript block three times and re-ran `node stats.js` each time, never
// applying anything. This is the single most damaging pattern for fix-tasks
// (every SWE-bench instance is "fix this bug").
//
// Where isolateRewrite fires when the model rewrites TOO much (write_file when an
// edit_file would do), this fires when the model applies NOTHING: it described an
// edit in a code fence but called no mutation tool. It redirects the model to
// actually apply the change, BEFORE cycle detection gives up.
//
// Fires at most once per run (`unappliedEditNudged`) so a false positive — an
// explanatory code block the model never meant to apply — costs one message, not
// a loop. Returns `true` when a nudge was injected.
// ---------------------------------------------------------------------------

// Whether the model CALLED a file tool (or an alias of one), not whether the
// call landed: after a failed edit_file, "you never applied it — use edit_file"
// would be wrong, and the edit's own error already says what to fix (ADR-008).
const isMutationCall = (name: string): boolean => fileToolName(name) !== null;

// Tools that signal the model THINKS it's checking an edit it believes it made —
// re-running the script, re-reading the file, checking diagnostics. Their
// presence alongside an unapplied code block is what distinguishes "described a
// fix then verified the phantom change" from a plain explanatory aside.
const VERIFY_TOOLS = new Set(['run_command', 'run_tests', 'read_file', 'get_diagnostics']);

// Fenced-block languages that denote source the model intends as file content
// (not a tool-call ```json block, not a shell transcript, not a diff view).
const CODE_FENCE_LANGS = new Set([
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

// A fenced block only counts as an intended edit when it carries real code
// structure — a keyword/operator plus at least two non-trivial lines — so a
// one-liner or a prose snippet in a ```text block doesn't trip it.
const CODE_STRUCTURE = /\b(function|const|let|var|def|class|return|import|export|if|for|while)\b|=>|[;{}]/;

/** The fenced code blocks in the model's turn text that read as an intended
 *  file edit (a source-language fence with real, multi-line code). */
function editShapedCodeBlocks(text: string): string[] {
  const fence = /```([\w+#]*)\n([\s\S]*?)```/g;
  const blocks: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = fence.exec(text)) !== null) {
    const lang = m[1].toLowerCase();
    const body = m[2];
    if (!CODE_FENCE_LANGS.has(lang)) continue;
    const codeLines = body.split('\n').filter((l) => l.trim().length > 0);
    if (codeLines.length >= 2 && CODE_STRUCTURE.test(body)) blocks.push(body);
  }
  return blocks;
}

/** True when the model's turn text contains a fenced code block that reads as an
 *  intended file edit (a source-language fence with real, multi-line code). */
export function hasEditShapedCodeBlock(text: string): boolean {
  return editShapedCodeBlocks(text).length > 0;
}

function textOf(msg: ChatMessage): string {
  return typeof msg.content === 'string'
    ? msg.content
    : msg.content
        .filter((b) => b.type === 'text')
        .map((b) => (b as { text: string }).text)
        .join(' ');
}

/**
 * read_file results the model got since the user's request, newest first. The
 * walk stops at the request the same way actionReprompt's walks do
 * (isUserRequestMessage, which this module can't import: actionReprompt
 * imports it): a text-only user message that is not a '['-injection and is
 * part of the request text.
 */
function readResultsSinceRequest(messages: ChatMessage[], requestText?: string): string[] {
  const out: string[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role !== 'user') continue;
    const blocks = typeof msg.content === 'string' ? [] : msg.content;
    const results = blocks.filter((b): b is ToolResultContentBlock => b.type === 'tool_result');
    if (results.length === 0) {
      const t = textOf(msg).trim();
      if (t.startsWith('[') || t === '' || (requestText !== undefined && !requestText.includes(t))) continue;
      break;
    }
    for (const r of results)
      if (!r.is_error && r.content.includes('<tool_output tool="read_file"')) out.push(r.content);
  }
  return out;
}

/**
 * Detect "described an edit in a code fence but applied nothing, then verified"
 * and nudge the model to actually apply the change with edit_file / write_file.
 * No-op unless: an edit-shaped code block is present, NO mutation tool ran this
 * turn, at least one verify/execute tool ran, and the run hasn't nudged yet.
 */
export function applyUnappliedEditNudge(
  state: LoopState,
  pendingToolUses: ToolUseContentBlock[],
  fullText: string,
  callbacks: AgentCallbacks,
): boolean {
  if (state.unappliedEditNudged) return false;
  if (!fullText || !hasEditShapedCodeBlock(fullText)) return false;

  const appliedAnEdit = pendingToolUses.some((tu) => isMutationCall(tu.name));
  if (appliedAnEdit) return false; // the model did apply something — nothing to nudge

  const verified = pendingToolUses.some((tu) => VERIFY_TOOLS.has(tu.name));
  if (!verified) return false; // a code block with no follow-up verify is likely just explanation

  // The code blocks are the file as the model READ it, and nothing has changed:
  // the model is showing the current code, not an edit it forgot to apply.
  // "The file on disk is UNCHANGED … apply your change now" is then false, and
  // on a request that needs no change it talks the model into one: ministral-3
  // quoted greeter.ts as "already matches the requirement", ran
  // get_diagnostics, got this nudge, and went on to edit or to build test
  // scaffolding in 4 of the 7 no-op-recognition trials where it fired
  // (agent eval 2026-12-24). Not counted as the run's one nudge: a later real
  // unapplied edit still gets it.
  if (state.fileMutations === 0 && state.shellRanUnchecked !== true) {
    const reads = readResultsSinceRequest(state.messages, state.userRequestText);
    const blocks = editShapedCodeBlocks(fullText);
    if (reads.length > 0 && blocks.every((b) => reads.some((r) => fenceAlreadyInFile(b, r)))) {
      state.logger?.info('Unapplied-edit nudge suppressed: the printed code is the file as read, and nothing changed');
      return false;
    }
  }

  state.unappliedEditNudged = true;
  callbacks.onText('\n💡 You wrote code but never applied it — use edit_file/write_file to change the file.\n');
  injectNudge(state, 'unapplied-edit', [
    {
      type: 'text' as const,
      text:
        'You wrote code in a ``` block but did not call edit_file or write_file, so the file on disk is ' +
        'UNCHANGED — describing a change never modifies a file. That is why re-running produced the same result. ' +
        'Apply your change now with a tool call: use edit_file to replace the specific broken lines (preferred), ' +
        'or write_file to replace the whole file. Then re-run to verify.',
    },
  ]);
  return true;
}
