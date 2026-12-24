import { describe, it, expect, vi } from 'vitest';
import { applyUnappliedEditNudge, hasEditShapedCodeBlock } from './unappliedEdit.js';
import { stubLoopState } from './testHelpers.js';
import type { AgentCallbacks } from '../loop.js';
import type { ToolUseContentBlock } from '../../ollama/types.js';

const tu = (name: string, input: Record<string, unknown> = {}): ToolUseContentBlock => ({
  type: 'tool_use',
  id: `id-${name}`,
  name,
  input,
});

const callbacks = () => ({ onText: vi.fn() }) as unknown as AgentCallbacks;

const RUN = tu('run_command', { command: 'node src/stats.js' });
const JS_FIX =
  'Let me fix it:\n```javascript\nfunction avg(a){\n  return a.reduce((s,n)=>s+n,0)/a.length;\n}\n```\nNow re-run.';

describe('hasEditShapedCodeBlock', () => {
  it('detects a multi-line source-language fence', () => {
    expect(hasEditShapedCodeBlock(JS_FIX)).toBe(true);
    expect(hasEditShapedCodeBlock('```python\ndef f(x):\n    return x + 1\n```')).toBe(true);
  });

  // Every accepted fence language must be recognized — pins each entry of
  // CODE_FENCE_LANGS so dropping one is caught (a two-line body with structure).
  it.each([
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
  ])('recognizes the %s fence language', (lang) => {
    expect(hasEditShapedCodeBlock(`\`\`\`${lang}\nconst x = 1;\nreturn x;\n\`\`\``)).toBe(true);
  });

  // Each code-structure token alone (with a 2nd line) qualifies a block — pins
  // the CODE_STRUCTURE alternation so removing a branch is caught.
  it.each(['function', 'const', 'let', 'var', 'def', 'class', 'return', 'import', 'export', 'if', 'for', 'while'])(
    'treats the "%s" keyword as code structure',
    (kw) => {
      expect(hasEditShapedCodeBlock(`\`\`\`text\n${kw} something\nsecond line\n\`\`\``)).toBe(false); // wrong lang
      expect(hasEditShapedCodeBlock(`\`\`\`python\n${kw} something\nsecond line\n\`\`\``)).toBe(true);
    },
  );

  it.each(['=>', ';', '{', '}'])('treats the "%s" operator as code structure', (op) => {
    expect(hasEditShapedCodeBlock(`\`\`\`go\nfoo ${op} bar\nsecond line\n\`\`\``)).toBe(true);
  });

  it('requires at least two non-blank code lines (boundary)', () => {
    // One code line — not enough.
    expect(hasEditShapedCodeBlock('```js\nconst x = 1;\n```')).toBe(false);
    // Two — enough. Blank lines do not count toward the two.
    expect(hasEditShapedCodeBlock('```js\nconst x = 1;\n\n\nreturn x;\n```')).toBe(true);
  });

  it('a source-language fence with no code structure does not qualify', () => {
    // Two lines, right language, but no keyword/operator.
    expect(hasEditShapedCodeBlock('```python\nhello world\nsecond plain line\n```')).toBe(false);
  });

  it('ignores tool-call json fences and prose', () => {
    expect(hasEditShapedCodeBlock('```json\n{"name":"read_file","arguments":{"path":"a.ts"}}\n```')).toBe(false);
    expect(hasEditShapedCodeBlock('Here is the plan in prose, no code fence at all.')).toBe(false);
    expect(hasEditShapedCodeBlock('```text\njust some notes\nacross two lines\n```')).toBe(false);
  });

  it('ignores a trivial one-line snippet', () => {
    expect(hasEditShapedCodeBlock('```js\nconsole.log(x)\n```')).toBe(false);
  });
});

describe('applyUnappliedEditNudge', () => {
  it('fires on the run-fix pattern: code block + verify tool + no mutation', () => {
    const state = stubLoopState();
    const cb = callbacks();
    const before = state.messages.length;
    expect(applyUnappliedEditNudge(state, [RUN], JS_FIX, cb)).toBe(true);
    expect(state.unappliedEditNudged).toBe(true);
    expect(state.messages.length).toBe(before + 1);
    const pushed = state.messages.at(-1)!;
    expect(pushed.role).toBe('user');
    expect(JSON.stringify(pushed.content)).toMatch(/edit_file or write_file/);
    expect(cb.onText).toHaveBeenCalled();
  });

  it('does NOT fire when the model actually applied an edit', () => {
    const state = stubLoopState();
    const cb = callbacks();
    // Code block present, but edit_file was called — the edit was applied.
    expect(applyUnappliedEditNudge(state, [tu('edit_file', { path: 'src/stats.js' }), RUN], JS_FIX, cb)).toBe(false);
    expect(state.messages).toHaveLength(0);
  });

  // Every file tool, and an alias of each, must suppress the nudge (paired with a
  // verify tool + code block, which would otherwise fire).
  it.each(['write_file', 'edit_file', 'delete_file', 'create_file', 'str_replace', 'remove_file'])(
    'does NOT fire when %s was called this turn',
    (mutTool) => {
      const state = stubLoopState();
      expect(applyUnappliedEditNudge(state, [tu(mutTool, { path: 'src/stats.js' }), RUN], JS_FIX, callbacks())).toBe(
        false,
      );
      expect(state.messages).toHaveLength(0);
    },
  );

  // A call that failed still suppresses it: the model did use edit_file, and
  // "never applied it — use edit_file" would contradict the edit's own error.
  it('does NOT fire when an edit_file call failed this turn', () => {
    const state = stubLoopState();
    const edit = tu('edit_file', { path: 'src/stats.js' });
    state.toolOutcomes.set(edit.id, { kind: 'failed', paths: ['src/stats.js'] });
    expect(applyUnappliedEditNudge(state, [edit, RUN], JS_FIX, callbacks())).toBe(false);
  });

  // A name that is neither a tool nor an alias of one is not a file change.
  it('fires when the only "mutation" was a tool that does not exist', () => {
    const state = stubLoopState();
    expect(
      applyUnappliedEditNudge(state, [tu('apply_patch', { path: 'src/stats.js' }), RUN], JS_FIX, callbacks()),
    ).toBe(true);
  });

  // Every verify tool must enable the nudge — pins each VERIFY_TOOLS entry.
  it.each([
    ['run_command', { command: 'node x.js' }],
    ['run_tests', {}],
    ['read_file', { path: 'src/stats.js' }],
    ['get_diagnostics', { path: 'src/stats.js' }],
  ] as const)('fires when the verify tool is %s (code block, no mutation)', (verifyTool, input) => {
    const state = stubLoopState();
    expect(applyUnappliedEditNudge(state, [tu(verifyTool, { ...input })], JS_FIX, callbacks())).toBe(true);
  });

  it('does NOT fire without a verify/execute tool (likely just explanation)', () => {
    const state = stubLoopState();
    // A code block plus only a grep — exploring, not verifying a phantom edit.
    expect(applyUnappliedEditNudge(state, [tu('grep', { query: 'avg' })], JS_FIX, callbacks())).toBe(false);
  });

  it('does NOT fire when there is no edit-shaped code block', () => {
    const state = stubLoopState();
    expect(applyUnappliedEditNudge(state, [RUN], 'The script fails because avg is NaN.', callbacks())).toBe(false);
  });

  it('fires at most once per run', () => {
    const state = stubLoopState();
    expect(applyUnappliedEditNudge(state, [RUN], JS_FIX, callbacks())).toBe(true);
    // Second identical occurrence — already nudged, so no-op.
    expect(applyUnappliedEditNudge(state, [RUN], JS_FIX, callbacks())).toBe(false);
    expect(state.messages).toHaveLength(1);
  });

  // Agent eval 2026-12-24, ministral-3, no-op-recognition: the model quoted
  // greeter.ts as it had read it ("already matches the requirement"), ran
  // get_diagnostics, and was told the file was UNCHANGED and to apply its change.
  describe('when the printed code is the file as the model read it', () => {
    const GREETER = "export function greet(name: string): string {\n  return 'Hello, ' + name;\n}\n";
    const QUOTE =
      'The `greet` function already matches the requirement:\n```typescript\n' +
      GREETER +
      '```\nNo changes are needed.';
    const DIAG = tu('get_diagnostics', { path: 'src/greeter.ts' });

    function stateAfterRead(content = GREETER) {
      return stubLoopState({
        messages: [
          { role: 'user', content: 'Update the `greet` function in `src/greeter.ts`.' },
          { role: 'assistant', content: [{ type: 'tool_use', id: 'r1', name: 'read_file', input: {} }] },
          {
            role: 'user',
            content: [
              {
                type: 'tool_result',
                tool_use_id: 'r1',
                content: `<tool_output tool="read_file">\n${content}</tool_output>`,
              },
            ],
          },
        ],
      });
    }

    it("does not fire, and does not use up the run's one nudge", () => {
      const state = stateAfterRead();
      expect(applyUnappliedEditNudge(state, [DIAG], QUOTE, callbacks())).toBe(false);
      expect(state.unappliedEditNudged).toBe(false);
      expect(state.messages).toHaveLength(3);
    });

    it('still fires when the printed code differs from what was read', () => {
      const state = stateAfterRead('export function greet(name: string): string {\n  return name;\n}\n');
      expect(applyUnappliedEditNudge(state, [DIAG], QUOTE, callbacks())).toBe(true);
    });

    it('still fires once a file changed in the run (the read may be stale)', () => {
      const state = stateAfterRead();
      state.fileMutations = 1;
      expect(applyUnappliedEditNudge(state, [DIAG], QUOTE, callbacks())).toBe(true);
    });

    it('still fires when the read came before the request', () => {
      const state = stateAfterRead();
      state.messages.push({ role: 'user', content: 'Now make it return a template literal in src/greeter.ts.' });
      expect(applyUnappliedEditNudge(state, [DIAG], QUOTE, callbacks())).toBe(true);
    });
  });
});
