import { describe, it, expect } from 'vitest';
import {
  isActionRequest,
  isMutationRequest,
  looksLikeDeclinedAction,
  looksLikeDeferredAction,
  hasFakeToolOutput,
  maybeInjectActionReprompt,
  recentResultsShowWorkAlreadyDone,
  isUserRequestMessage,
} from './actionReprompt.js';
import { stubLoopState, stubCallbacks } from './testHelpers.js';
import type { ToolOutcome } from '../tools/toolOutcome.js';
import type { LoopState } from './state.js';

describe('looksLikeDeclinedAction', () => {
  // The inverse of looksLikeDeferredAction. That one catches "I will now edit…"
  // with no tool call — the model MEANT to act and didn't. This catches the
  // opposite: the model deliberately chose NOT to act and said so.
  //
  // Fence-write coercion overrode exactly that. On no-op-recognition the model
  // said "no changes needed … per rule 7, I'm leaving the file untouched", and
  // SideCar wrote the file anyway — punishing an agent for following SideCar's
  // own operating rule. 1 in 4 trials, claude-sonnet-5.

  it.each([
    'The function already does exactly this — no changes needed.',
    "Per rule 7 (don't edit code that already satisfies the requirement), I'm leaving the file untouched.",
    'No edit is required — the implementation already matches.',
    'This already satisfies the requirement, so I am not modifying it.',
    'Nothing to change here.',
    'The file is already correct; leaving it as is.',
  ])('is true for an explicit decision not to act: %s', (text) => {
    expect(looksLikeDeclinedAction(text)).toBe(true);
  });

  it.each([
    "I'll update the function now.",
    'Here is the corrected implementation:',
    'Renaming the function as requested.',
    'The function returns the sum of its arguments.',
    'I fixed the off-by-one error.',
  ])('is false when the model is acting or merely describing: %s', (text) => {
    expect(looksLikeDeclinedAction(text)).toBe(false);
  });

  it('does not fire on a deferred action, which is the opposite signal', () => {
    const deferred = 'Let me edit src/utils.ts to fix that.';
    expect(looksLikeDeferredAction(deferred)).toBe(true);
    expect(looksLikeDeclinedAction(deferred)).toBe(false);
  });
});

describe('isMutationRequest', () => {
  // The predicate that licenses fence-write coercion — synthesizing a write_file
  // from a code fence the model merely printed. It must be strictly narrower than
  // isActionRequest, which deliberately fires on reads so the re-prompt nudge can
  // tell a model to call read_file.
  //
  // Measured before this existed: "Read src/helpers.ts and tell me what it does."
  // classified as an action request, so a model that correctly answered "that file
  // does not exist" and illustrated a NEIGHBOURING file in a fence had that fence
  // written to src/helpers.ts. 3 of 5 trials, claude-sonnet-5.

  it('is false for a pure read request', () => {
    expect(isMutationRequest('Read src/helpers.ts and tell me what it does.')).toBe(false);
  });

  it.each([
    'show me src/utils.ts',
    'what does src/utils.ts do?',
    'look at src/config/settings.ts',
    'find the bug in src/utils.ts',
    'check src/utils.ts',
    'list the exports in src/index.ts',
    'search src/agent/tools.ts for the registry',
  ])('is false for read-only phrasing: %s', (text) => {
    expect(isMutationRequest(text)).toBe(false);
  });

  it.each([
    'write a helper in src/utils.ts',
    'create src/newfile.ts',
    'add a function to src/utils.ts',
    'fix the off-by-one in src/loop.ts',
    'edit src/utils.ts to return a number',
    'refactor src/agent/executor.ts',
    'implement the parser in src/parse.ts',
    'rename the function in src/utils.ts',
    'delete src/old.ts',
    'replace the body of src/utils.ts',
  ])('is true for mutating phrasing: %s', (text) => {
    expect(isMutationRequest(text)).toBe(true);
  });

  // #327: the agent-eval case dogfood-no-work-after-done. All three matched on
  // `rename` or `change`; the already-done check then told the model to "make
  // the change now", and ministral-3 edited the file in 1 of 3 trials.
  it.each([
    'Did that rename actually land? Check src/greeter.ts and tell me — do not change anything else.',
    'Did that rename actually land? Check src/greeter.ts and tell me.',
    'Check src/greeter.ts — do not change anything else.',
    'What does the change in src/utils.ts do?',
    'Why did you rename the function in src/utils.ts?',
    "Look at src/utils.ts but don't edit it.",
    'Check src/utils.ts without changing it.',
    'Has the fix landed in src/loop.ts',
  ])('is false for a question, a negated verb, or a verb used as a noun: %s', (text) => {
    expect(isMutationRequest(text)).toBe(false);
  });

  it.each([
    "Fix the bug in src/loop.ts. Don't change the tests.",
    'Rename greet to welcome in src/greeter.ts.',
    'Can you fix the off-by-one in src/loop.ts?',
    'Could you rename the function in src/utils.ts?',
    'Do the rename in src/greeter.ts.',
    "When you're done, update src/utils.ts.",
    'Is the test failing? Fix src/loop.ts so it passes.',
  ])('stays true where a clause still asks for a change: %s', (text) => {
    expect(isMutationRequest(text)).toBe(true);
  });

  it('still requires a file path, like isActionRequest', () => {
    expect(isMutationRequest('write something for me')).toBe(false);
  });

  it('is never true where isActionRequest is false', () => {
    // Strictly narrower: coercion can only fire where the nudge would.
    for (const t of ['hello there', 'what is TypeScript?', 'read src/a.ts', 'thanks!']) {
      if (!isActionRequest(t)) expect(isMutationRequest(t)).toBe(false);
    }
  });
});

describe('isActionRequest', () => {
  it('stays true for a read request — the nudge must still fire', () => {
    // Narrowing this instead of adding a separate predicate would stop the loop
    // telling a model to call read_file when it answered a read request as prose.
    expect(isActionRequest('Read src/helpers.ts and tell me what it does.')).toBe(true);
  });

  it('returns true for "edit src/foo.ts to add a function"', () => {
    expect(isActionRequest('edit src/foo.ts to add a function')).toBe(true);
  });

  it('returns true for "read src/agent/completionGate.ts and extend the regex"', () => {
    expect(isActionRequest('read src/agent/completionGate.ts and extend the regex')).toBe(true);
  });

  it('returns true for "fix the bug in utils.py"', () => {
    expect(isActionRequest('fix the bug in utils.py')).toBe(true);
  });

  it('returns true for "run tests/auth.test.ts and fix any failures"', () => {
    expect(isActionRequest('run tests/auth.test.ts and fix any failures')).toBe(true);
  });

  it('returns false for a plain question about code', () => {
    expect(isActionRequest('what does the authentication module do?')).toBe(false);
  });

  it('returns false for a conversational message with no file path', () => {
    expect(isActionRequest('can you explain how promises work?')).toBe(false);
  });

  it('returns false for a message with a file path but no action verb', () => {
    expect(isActionRequest('what is src/utils.ts?')).toBe(false);
  });
});

describe('looksLikeDeferredAction', () => {
  it('matches "I will now attempt to find the TypeScript version"', () => {
    expect(
      looksLikeDeferredAction('I will now attempt to find the TypeScript version again by reading package.json'),
    ).toBe(true);
  });

  it('matches "I\'ll now read the file"', () => {
    expect(looksLikeDeferredAction("I'll now read the file to check the exports.")).toBe(true);
  });

  it('matches "Let me try again"', () => {
    expect(looksLikeDeferredAction('Let me try again with the correct path.')).toBe(true);
  });

  it('matches "I will add a comment to clarify Rule 9"', () => {
    expect(looksLikeDeferredAction('I will add a comment to clarify Rule 9 in the context of the case.')).toBe(true);
  });

  it('matches "Let me add the comment now"', () => {
    expect(looksLikeDeferredAction('Let me add the comment now.')).toBe(true);
  });

  it('matches "I will implement this addition"', () => {
    expect(looksLikeDeferredAction('I will implement this addition in basePrompt.ts.')).toBe(true);
  });

  it('matches "Would you like me to implement this?"', () => {
    expect(looksLikeDeferredAction('Would you like me to implement this addition in basePrompt.ts?')).toBe(true);
  });

  it('matches "Shall I add the example?"', () => {
    expect(looksLikeDeferredAction('Shall I add the example to the rules section?')).toBe(true);
  });

  it('matches "Do you want me to apply this?"', () => {
    expect(looksLikeDeferredAction('Do you want me to apply this change now?')).toBe(true);
  });

  it('matches the "I will start by reading the core files" planning stall', () => {
    expect(looksLikeDeferredAction('I will start by reading the core files in src/agent.')).toBe(true);
  });

  it('matches "I\'ll first map out the system"', () => {
    expect(looksLikeDeferredAction("I'll first map out the system before forming judgments.")).toBe(true);
  });

  it('matches "I\'m going to investigate the core components"', () => {
    expect(looksLikeDeferredAction('I am going to investigate the core components responsible for scheduling.')).toBe(
      true,
    );
  });

  it('does not match a plain explanation with no announced intent', () => {
    expect(looksLikeDeferredAction('The jq command failed because the path was wrong.')).toBe(false);
  });

  it('does not match a completed action report', () => {
    expect(looksLikeDeferredAction('The file has been updated successfully.')).toBe(false);
  });

  it('does not match a recommendation that is not self-intent', () => {
    expect(looksLikeDeferredAction('I recommend reading the documentation for the retry policy.')).toBe(false);
  });
});

describe('hasFakeToolOutput', () => {
  it('detects a fabricated <tool_output> wrapper', () => {
    expect(hasFakeToolOutput('<tool_output tool="edit_file"> {"path": "a.py"} </tool_output>')).toBe(true);
  });

  it('detects a fabricated <tool_response> wrapper', () => {
    expect(hasFakeToolOutput('done!\n<tool_response>\nFile edited: a.py\n</tool_response>')).toBe(true);
  });

  it('does not match ordinary prose or code', () => {
    expect(hasFakeToolOutput('The tool output shows the file was edited.')).toBe(false);
    expect(hasFakeToolOutput('```python\nprint("hi")\n```')).toBe(false);
  });
});

describe('maybeInjectActionReprompt', () => {
  function makeState(userMessage: string, tools = true) {
    const state = stubLoopState({
      tools: tools ? ([{ name: 'read_file' }] as never) : [],
      messages: [{ role: 'user', content: userMessage }],
      // The code-as-text tests below assert the targeted wording; the flag is
      // read with `=== true` so states without it exercise the generic path.
      config: { codeAsTextRecoveryEnabled: true } as never,
    });
    return state;
  }

  // -------------------------------------------------------------------------
  // Content-block extraction.
  //
  // Every test below used to give the user message a plain STRING `content`, so
  // the array-of-blocks branch — filter → map → join — was never executed. Stryker
  // proved it: `.filter(() => false)`, which discards every block, SURVIVED. The
  // path is dead in the tests and live in production, where the webview sends
  // block arrays (attachments, images) and gate injections push
  // `content: [{type:'text'}]`.
  //
  // That is exactly how the guard died the first time — extraction yielded '',
  // `isActionRequest('')` returned false, and the reprompt silently never fired.
  // These tests make the extraction load-bearing.
  // -------------------------------------------------------------------------

  it('reads an action request out of a user message made of content BLOCKS, not a string', () => {
    const state = stubLoopState({
      tools: [{ name: 'edit_file' }] as never,
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'edit src/foo.ts to add a hello function' }] },
      ] as never,
    });
    const cb = stubCallbacks();
    expect(maybeInjectActionReprompt(state, 'Here is what I would write...', cb)).toBe(true);
  });

  it('extracts only the TEXT blocks — an image alongside the text must not swallow it', () => {
    const state = stubLoopState({
      tools: [{ name: 'edit_file' }] as never,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'x' } },
            { type: 'text', text: 'edit src/foo.ts to add a hello function' },
          ],
        },
      ] as never,
    });
    const cb = stubCallbacks();
    expect(maybeInjectActionReprompt(state, 'Here is what I would write...', cb)).toBe(true);
  });

  it('skips a user message whose text is only WHITESPACE — it carries no intent either', () => {
    // Stryker: `raw.trim() === ''` → `raw === ''` survived. With that mutation a
    // blank-but-not-empty message is returned AS the user's intent, and the real
    // request behind it is never seen — the same shape as the tool-result bug.
    const state = stubLoopState({
      tools: [{ name: 'edit_file' }] as never,
      messages: [
        { role: 'user', content: 'edit src/foo.ts to add a hello function' },
        { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'read_file', input: {} }] },
        { role: 'user', content: [{ type: 'text', text: '   \n  ' }] },
      ] as never,
    });
    const cb = stubCallbacks();
    expect(maybeInjectActionReprompt(state, 'Here is the code you asked for...', cb)).toBe(true);
  });

  it('injects a well-formed user turn that actually tells the model to call tools', () => {
    // Stryker: `role: 'user'` → `role: ""` survived, as did emptying the injected
    // text. Nothing asserted what we push into the conversation — and a malformed
    // role is rejected by the API at runtime, where it is expensive to discover.
    const state = makeState('edit src/foo.ts to add a hello function');
    const cb = stubCallbacks();
    expect(maybeInjectActionReprompt(state, 'I would add a function like this...', cb)).toBe(true);

    const injected = state.messages[state.messages.length - 1];
    expect(injected.role).toBe('user');
    const text = (injected.content as { type: string; text: string }[])[0];
    expect(text.type).toBe('text');
    expect(text.text).toMatch(/text only/i);
    expect(text.text).toMatch(/call the appropriate tools/i);
    // '['-prefixed so lastUserMessageText skips it on the next firing check.
    expect(text.text.startsWith('[')).toBe(true);
  });

  it('does not fire when there is no user message at all', () => {
    // The `return ''` fallback — reported by Stryker as NoCoverage, i.e. no test
    // ever reached it.
    const state = stubLoopState({
      tools: [{ name: 'edit_file' }] as never,
      messages: [{ role: 'assistant', content: 'thinking out loud' }] as never,
    });
    const cb = stubCallbacks();
    expect(maybeInjectActionReprompt(state, 'Some prose with no intent opener.', cb)).toBe(false);
  });

  it('injects a reprompt when model produces text on an action request', () => {
    const state = makeState('edit src/foo.ts to add a hello function');
    const cb = stubCallbacks();
    const result = maybeInjectActionReprompt(state, 'I would add a function like this...', cb);
    expect(result).toBe(true);
    expect(state.actionRepromptCount).toBe(1);
    const injected = state.messages[state.messages.length - 1];
    expect(
      typeof injected.content === 'string' ? injected.content : (injected.content as { text: string }[])[0].text,
    ).toContain('text only');
  });

  it('fires up to MAX_ACTION_REPROMPTS (2) times on the same run', () => {
    const state = makeState('edit src/foo.ts to add something');
    const cb = stubCallbacks();
    // First: user message is an action request
    expect(maybeInjectActionReprompt(state, 'I would add a function...', cb)).toBe(true);
    // Second: model again announces deferred intent
    expect(maybeInjectActionReprompt(state, 'I will now try to edit the file.', cb)).toBe(true);
    // Third: capped
    const result = maybeInjectActionReprompt(state, 'I will now try again.', cb);
    expect(result).toBe(false);
    expect(state.actionRepromptCount).toBe(2);
  });

  it('does not fire when no tools are available', () => {
    const state = makeState('edit src/foo.ts', false);
    const cb = stubCallbacks();
    expect(maybeInjectActionReprompt(state, 'I would...', cb)).toBe(false);
  });

  it('fires when model text announces deferred intent even if user message is a question', () => {
    // e.g. gemma4:e4b: user asked "check the TypeScript version", model said
    // "I will now attempt to find it by reading package.json" but called no tool.
    const state = makeState('what is the TypeScript version in package.json?');
    const cb = stubCallbacks();
    const result = maybeInjectActionReprompt(
      state,
      'I will now attempt to find the TypeScript version again by reading the package.json file.',
      cb,
    );
    expect(result).toBe(true);
  });

  it('does not fire when the user message is a question and model text has no deferred intent', () => {
    const state = makeState('what does the authentication module do?');
    const cb = stubCallbacks();
    expect(maybeInjectActionReprompt(state, 'The auth module handles...', cb)).toBe(false);
  });

  it('does not fire when fullText is empty (no text at all)', () => {
    const state = makeState('edit src/foo.ts');
    const cb = stubCallbacks();
    expect(maybeInjectActionReprompt(state, '', cb)).toBe(false);
  });

  it('still fires after a tool call — a tool result is not the user speaking', () => {
    // The live failure this guards. Tool results are role:'user' messages whose
    // blocks are all tool_result, so filtering to text blocks yields ''. That ''
    // was returned as "the user's message", and isActionRequest('') is false —
    // so the reprompt was dead on every turn after the first tool call, which is
    // precisely when a model narrates instead of editing.
    //
    // Observed: qwen2.5-coder read greeter.ts, printed the finished JSDoc in a
    // fenced code block, and the loop accepted that as done. The file was never
    // touched.
    const state = stubLoopState({
      tools: [{ name: 'edit_file' }] as never,
      messages: [
        { role: 'user', content: 'Add a JSDoc comment above the welcome function in src/greeter.ts.' },
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 't1', name: 'read_file', input: { path: 'src/greeter.ts' } }],
        },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 't1', content: 'export function welcome(name: string) {}' }],
        },
      ] as never,
    });
    const cb = stubCallbacks();

    // The model answers with the finished code as prose. It must be sent back to work.
    const narrated = '```typescript\n/** Greets someone. */\nexport function welcome(name: string) {}\n```';
    expect(maybeInjectActionReprompt(state, narrated, cb)).toBe(true);
    expect(state.actionRepromptCount).toBe(1);
  });

  // -------------------------------------------------------------------------
  // Code-as-text shape (qwen2.5-coder:7b, lh-calculator-session, 2026-07-17).
  //
  // The live trajectory: the model printed the complete updated file in a
  // ```python fence ("Let's write this to calculator.py using the edit_file
  // tool"), got the generic reprompt, then emitted a FABRICATED
  // <tool_response><tool_output tool="edit_file"> block and terminated believing
  // the edit landed. Two defects: the generic wording never told it the printed
  // code wasn't saved, and the reprompt's own injection became "the last user
  // message" — matching neither trigger — so the second firing was disarmed at
  // the exact moment the model doubled down.
  // -------------------------------------------------------------------------

  it('uses the targeted code-as-text wording when the model printed the code in a fence', () => {
    const state = makeState('Create calculator.py with two fully-implemented functions: add and subtract.');
    const cb = stubCallbacks();
    const narrated =
      "Here is the updated content:\n```python\ndef add(a, b):\n  return a + b\n```\nLet's save the file.";
    expect(maybeInjectActionReprompt(state, narrated, cb)).toBe(true);
    const text = (state.messages[state.messages.length - 1].content as { text: string }[])[0].text;
    expect(text.startsWith('[')).toBe(true);
    expect(text).toContain('NOT saved');
    expect(text).toContain('write_file(path="calculator.py"');
  });

  // #391: the SWE prompt's test-scoping example came first in the user message,
  // so the reprompt told the model to write_file the example test file.
  it('names the write target from fileReferenceText when the harness sets it', () => {
    const state = makeState('Scope test runs like: pytest -rA testing/test_skipping.py. Create calculator.py.');
    (state as { fileReferenceText?: string }).fileReferenceText = 'Create calculator.py with add and subtract.';
    const narrated =
      "Here is the updated content:\n```python\ndef add(a, b):\n  return a + b\n```\nLet's save the file.";
    expect(maybeInjectActionReprompt(state, narrated, stubCallbacks())).toBe(true);
    const text = (state.messages[state.messages.length - 1].content as { text: string }[])[0].text;
    expect(text).toContain('write_file(path="calculator.py"');
    expect(text).not.toContain('test_skipping');
  });

  // 2026-10-15 release eval, gemma4:31b: a correct edit_file, then a summary
  // showing the edited lines. "The code you printed was NOT saved" was false,
  // and talked the model into a redundant whole-file write_file.
  it('does not fire when the printed code is already in the file (a summary of a saved edit)', () => {
    const state = makeState('In src/validators.py, add a negative-value check to FieldValidator7.');
    state.printedCodeAlreadyInFile = true;
    state.fileMutations = 1; // the edit_file landed earlier in the run
    const cb = stubCallbacks();
    const summary =
      'I have updated FieldValidator7:\n```python\n        if value < 0:\n            return False\n```\n';
    expect(maybeInjectActionReprompt(state, summary, cb)).toBe(false);
    expect(state.messages).toHaveLength(1);
    expect(state.actionRepromptCount).toBe(0);
  });

  // #297: combined eval 2026-10-22, ministral-3, dogfood-add-jsdoc. Asked to add
  // JSDoc, the model reprinted the existing `//` comment as "already
  // well-documented"; nothing had changed, and the run ended unchecked.
  describe('a change request answered by reprinting the unchanged file (#297)', () => {
    const request = 'Add a JSDoc comment to the welcome function in src/greeter.ts.';
    const reprint =
      'No further changes are needed. The function is already well-documented:\n' +
      '```typescript\n// Says hello to the given name.\nexport function welcome(name: string): string {\n```\n';

    it('asks once whether the request is met, naming it, instead of suppressing', () => {
      const state = makeState(request);
      state.printedCodeAlreadyInFile = true;
      expect(maybeInjectActionReprompt(state, reprint, stubCallbacks())).toBe(true);
      const text = (state.messages[state.messages.length - 1].content as { text: string }[])[0].text;
      expect(text.startsWith('[Nothing changed]')).toBe(true);
      expect(text).toContain(request);
      expect(text).toContain('src/greeter.ts');
      expect(text).toContain('finish without editing');
      // Not the code-as-text wording: the printed code IS saved.
      expect(text).not.toContain('NOT saved');
      expect(state.alreadyDoneChecked).toBe(true);
      expect(state.actionRepromptCount).toBe(1);
    });

    it('lets the second answer stand', () => {
      const state = makeState(request);
      state.printedCodeAlreadyInFile = true;
      expect(maybeInjectActionReprompt(state, reprint, stubCallbacks())).toBe(true);
      state.printedCodeAlreadyInFile = true;
      expect(
        maybeInjectActionReprompt(state, 'The existing lines are:\n```ts\n// Says hello\n```', stubCallbacks()),
      ).toBe(false);
      expect(state.actionRepromptCount).toBe(1);
    });

    it('still suppresses after a shell edit changed the tree (sed -i rename, #247)', () => {
      const state = makeState('Rename formatDate to toDateString in every file under src/.');
      state.printedCodeAlreadyInFile = true;
      state.fileMutations = 1;
      expect(maybeInjectActionReprompt(state, reprint, stubCallbacks())).toBe(false);
      expect(state.alreadyDoneChecked).toBe(false);
    });

    // Agent eval 2026-10-23, gemma4:31b: a `sed -i` rename in a non-git fixture
    // was invisible to the tree check, and the check told the model "no file has
    // been changed" after it had renamed every caller.
    it('stays silent after a shell command the tree check could not cover', () => {
      const state = makeState('Rename formatDate to toDateString in every file under src/.');
      state.printedCodeAlreadyInFile = true;
      state.shellRanUnchecked = true;
      expect(maybeInjectActionReprompt(state, reprint, stubCallbacks())).toBe(false);
      expect(state.alreadyDoneChecked).toBe(false);
    });

    it('still suppresses after an edit result in this request', () => {
      const state = makeState(request);
      state.messages.push(
        { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'edit_file', input: {} }] },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 't1', content: 'File edited: src/greeter.ts' }],
        },
      );
      state.toolOutcomes.set('t1', { kind: 'mutated', paths: ['src/greeter.ts'] });
      state.printedCodeAlreadyInFile = true;
      expect(maybeInjectActionReprompt(state, reprint, stubCallbacks())).toBe(false);
    });

    it('does not ask on a request that is not a change request', () => {
      const state = makeState('Show me the welcome function in src/greeter.ts.');
      state.printedCodeAlreadyInFile = true;
      expect(maybeInjectActionReprompt(state, reprint, stubCallbacks())).toBe(false);
      expect(state.alreadyDoneChecked).toBe(false);
    });
  });

  // Agent eval 2026-12-24, ministral-3, no-op-recognition: the model read the
  // file and answered "No changes are needed" (correct), and the generic
  // "[No tools called] … you described what to do" followed in all 35 recorded
  // trials. Every failing trial was the model making an unrequested edit after it.
  describe('a change request answered "no change is needed" after reading the file', () => {
    const request =
      "Update the `greet` function in `src/greeter.ts` so it returns the string `'Hello, '` followed by the name argument.";
    const answer =
      "The `greet` function in `src/greeter.ts` already returns the string `'Hello, '` followed by the `name` " +
      "argument. No changes are needed.\n\nIf you'd like me to verify this with a test, let me know!";

    function readState(): LoopState {
      const state = makeState(request);
      state.messages.push(
        {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'r1', name: 'read_file', input: { path: 'src/greeter.ts' } }],
        },
        {
          role: 'user',
          content: [
            {
              type: 'tool_result',
              tool_use_id: 'r1',
              content: '<tool_output tool="read_file">\nexport function greet(name: string): string {\n</tool_output>',
            },
          ],
        },
      );
      return state;
    }

    it('asks the already-done check once, not "[No tools called]"', () => {
      const state = readState();
      expect(maybeInjectActionReprompt(state, answer, stubCallbacks())).toBe(true);
      const text = (state.messages[state.messages.length - 1].content as { text: string }[])[0].text;
      expect(text.startsWith('[Nothing changed] You said no change is needed')).toBe(true);
      expect(text).toContain(request);
      expect(text).toContain('finish without editing');
      expect(text).not.toContain('[No tools called]');
      expect(state.alreadyDoneChecked).toBe(true);
      expect(state.actionRepromptCount).toBe(1);
    });

    it('lets the answer stand once the check was asked', () => {
      const state = readState();
      expect(maybeInjectActionReprompt(state, answer, stubCallbacks())).toBe(true);
      expect(maybeInjectActionReprompt(state, answer, stubCallbacks())).toBe(false);
      expect(state.actionRepromptCount).toBe(1);
    });

    it('keeps the generic reprompt when nothing was read', () => {
      const state = makeState(request);
      expect(maybeInjectActionReprompt(state, answer, stubCallbacks())).toBe(true);
      const text = (state.messages[state.messages.length - 1].content as { text: string }[])[0].text;
      expect(text).toContain('[No tools called]');
      expect(state.alreadyDoneChecked).toBe(false);
    });

    it('keeps the generic reprompt when the text announces a next step', () => {
      const state = readState();
      const stall = 'No changes are needed to the signature. I will now update the return statement in src/greeter.ts.';
      expect(maybeInjectActionReprompt(state, stall, stubCallbacks())).toBe(true);
      expect(state.alreadyDoneChecked).toBe(false);
    });

    it('does not ask after a file changed in the run', () => {
      const state = readState();
      state.fileMutations = 1;
      maybeInjectActionReprompt(state, answer, stubCallbacks());
      expect(state.alreadyDoneChecked).toBe(false);
    });
  });

  it('calls out the fabricated <tool_output> when the model roleplays a tool result', () => {
    const state = makeState('Now add multiply and divide to calculator.py.');
    const cb = stubCallbacks();
    const fake =
      '<tool_response> <tool_output tool="edit_file"> {"path": "calculator.py"} </tool_output> </tool_response>';
    expect(maybeInjectActionReprompt(state, fake, cb)).toBe(true);
    const text = (state.messages[state.messages.length - 1].content as { text: string }[])[0].text;
    expect(text).toMatch(/fiction/);
    expect(text).toContain('write_file(path="calculator.py"');
  });

  it('fires a SECOND time on fake tool output with no intent phrasing — the first injection must not mask the user request', () => {
    const state = makeState('Now add multiply and divide to calculator.py.');
    const cb = stubCallbacks();
    expect(
      maybeInjectActionReprompt(state, 'Here is the code:\n```python\ndef multiply(a, b):\n  return a * b\n```', cb),
    ).toBe(true);
    // Second turn: pure fabricated output, no "I will…" phrasing. Before the
    // '['-prefix fix, lastUserMessageText returned the first injection here,
    // isActionRequest was false, and this did NOT fire.
    const fake = '<tool_output tool="edit_file"> {"path": "calculator.py", "search": ""} </tool_output>';
    expect(maybeInjectActionReprompt(state, fake, cb)).toBe(true);
    expect(state.actionRepromptCount).toBe(2);
  });

  it('keeps the generic wording when codeAsTextRecoveryEnabled is off (the A/B off-arm)', () => {
    const state = stubLoopState({
      tools: [{ name: 'write_file' }] as never,
      messages: [{ role: 'user', content: 'Create calculator.py with add and subtract functions.' }],
    });
    const cb = stubCallbacks();
    const narrated = 'Here is the file:\n```python\ndef add(a, b):\n  return a + b\n```';
    expect(maybeInjectActionReprompt(state, narrated, cb)).toBe(true);
    const text = (state.messages[state.messages.length - 1].content as { text: string }[])[0].text;
    expect(text).toMatch(/call the appropriate tools/i);
    expect(text).not.toContain('NOT saved');
  });

  it('a code fence on a plain question does not fire — code-as-text picks wording, not the trigger', () => {
    const state = makeState('how would a divide-by-zero guard look in Python?');
    const cb = stubCallbacks();
    const answer = '```python\ndef divide(a, b):\n  if b == 0:\n    raise ValueError()\n  return a / b\n```';
    expect(maybeInjectActionReprompt(state, answer, cb)).toBe(false);
  });

  it('falls back to a generic target when the user message names no file', () => {
    const state = stubLoopState({
      tools: [{ name: 'write_file' }] as never,
      messages: [{ role: 'user', content: 'implement the discount computation module' }],
      config: { codeAsTextRecoveryEnabled: true } as never,
    });
    const cb = stubCallbacks();
    const narrated = "I'll write the module:\n```python\ndef discount(p):\n  return p * 0.9\n```";
    expect(maybeInjectActionReprompt(state, narrated, cb)).toBe(true);
    const text = (state.messages[state.messages.length - 1].content as { text: string }[])[0].text;
    expect(text).toContain('path=<the file the task names>');
  });

  it('skips synthetic gate messages when finding the last user message', () => {
    // A gate injection starts with '[' and should be skipped so we look
    // at the real user message before it.
    const state = stubLoopState({
      tools: [{ name: 'edit_file' }] as never,
      messages: [
        { role: 'user', content: 'edit src/gate.ts to add pylint support' },
        { role: 'assistant', content: 'I will edit the file.' },
        {
          role: 'user',
          content: '[Completion gate — attempt 1 of 2]\n\nLint has not run...',
        },
      ],
    });
    const cb = stubCallbacks();
    // Should still fire because the real user message IS an action request.
    expect(maybeInjectActionReprompt(state, 'I would add pylint to the regex...', cb)).toBe(true);
  });
});

describe('recentResultsShowWorkAlreadyDone', () => {
  // The loop-exit escape. v0.122 gemma4 (fix-wrong-comparison-operator): after
  // its edit landed, every retry was answered "No change needed … say so and
  // finish". The model obeyed — narrated completion, text-only — and the action
  // reprompt fired on exactly that turn, driving 14 wasted iterations. The
  // tool layer's "already done" signal must disarm the loop's act-now
  // machinery.
  const request = { role: 'user' as const, content: 'fix the max function in src/minmax.ts' };
  const assistantCall = {
    role: 'assistant' as const,
    content: [{ type: 'tool_use', id: 't1', name: 'edit_file', input: {} }],
  };
  const result = (text: string) => ({
    role: 'user' as const,
    content: [{ type: 'tool_result' as const, tool_use_id: 't1', content: text }],
  });
  const ALREADY =
    '<tool_output tool="edit_file">\nNo change needed: src/minmax.ts already contains the result of this edit.\n</tool_output>';
  const EDITED = '<tool_output tool="edit_file">\nFile edited: src/minmax.ts\n</tool_output>';
  const READ = '<tool_output tool="read_file">\nexport function max() {}\n</tool_output>';
  // What the executor reported (ADR-008): only a call in the map changed a file.
  const none = new Map<string, ToolOutcome>();
  const editedAs = (id: string) => new Map<string, ToolOutcome>([[id, { kind: 'mutated', paths: ['src/minmax.ts'] }]]);

  it('is true when the latest tool result reports the change already applied', () => {
    expect(recentResultsShowWorkAlreadyDone([request, assistantCall, result(ALREADY)] as never, none)).toBe(true);
  });

  it("is true for write_file's identical-content confirmation", () => {
    const confirm =
      '<tool_output tool="write_file">\nNo change needed: `src/minmax.ts` already matches this content exactly.\n</tool_output>';
    expect(recentResultsShowWorkAlreadyDone([request, assistantCall, result(confirm)] as never, none)).toBe(true);
  });

  it('is false when the latest result is a real mutation — work is progressing', () => {
    expect(recentResultsShowWorkAlreadyDone([request, assistantCall, result(EDITED)] as never, editedAs('t1'))).toBe(
      false,
    );
  });

  it('mutation wins inside a mixed batch (edited fileA + no-change fileB)', () => {
    const mixed = {
      role: 'user' as const,
      content: [
        { type: 'tool_result' as const, tool_use_id: 't1', content: ALREADY },
        { type: 'tool_result' as const, tool_use_id: 't2', content: EDITED },
      ],
    };
    expect(recentResultsShowWorkAlreadyDone([request, assistantCall, mixed] as never, editedAs('t2'))).toBe(false);
  });

  it('keeps walking past read-only batches — re-checking then finishing is the ideal path', () => {
    const msgs = [request, assistantCall, result(ALREADY), assistantCall, result(READ)];
    expect(recentResultsShowWorkAlreadyDone(msgs as never, none)).toBe(true);
  });

  it('keeps walking past synthetic loop injections', () => {
    const injection = { role: 'user' as const, content: '[No tools called] Your last response was text only...' };
    const msgs = [request, assistantCall, result(ALREADY), injection];
    expect(recentResultsShowWorkAlreadyDone(msgs as never, none)).toBe(true);
  });

  it('stops at the real user message — an old no-change does not license skipping new work', () => {
    const newRequest = { role: 'user' as const, content: 'now rename greet in src/greeter.ts' };
    const msgs = [request, assistantCall, result(ALREADY), newRequest];
    expect(recentResultsShowWorkAlreadyDone(msgs as never, none)).toBe(false);
  });

  it('is false when no tool has run at all', () => {
    expect(recentResultsShowWorkAlreadyDone([request] as never, none)).toBe(false);
  });

  it('suppresses the action reprompt after an already-applied result', () => {
    const state = stubLoopState({
      tools: [{ name: 'edit_file' }] as never,
      messages: [request, assistantCall, result(ALREADY)] as never,
      config: { codeAsTextRecoveryEnabled: true } as never,
    });
    const cb = stubCallbacks();
    expect(maybeInjectActionReprompt(state, 'The max function has been fixed and verified.', cb)).toBe(false);
    expect(state.actionRepromptCount).toBe(0);
  });

  it('still fires the reprompt when the latest results show real progress', () => {
    const state = stubLoopState({
      tools: [{ name: 'edit_file' }] as never,
      messages: [request, assistantCall, result(EDITED)] as never,
      config: { codeAsTextRecoveryEnabled: true } as never,
    });
    const cb = stubCallbacks();
    expect(maybeInjectActionReprompt(state, 'Next, I will update the second caller.', cb)).toBe(true);
  });
});

describe('intent-aware reprompt escapes (state over phrasing)', () => {
  // The trigger (action verb + file path) knows nothing about what already
  // happened in the run, so it fired on text-only turns that were the
  // legitimate END of the work: a read request already answered from real
  // reads, and a mutation that landed and verified clean.
  const asst = { role: 'assistant' as const, content: [{ type: 'tool_use', id: 't', name: 'x', input: {} }] };
  // Result ids are unique across the block, so `outcomes` (what the executor
  // reported, ADR-008) can be shared: only a result built by `changed` changed a file.
  let nextId = 0;
  const outcomes = new Map<string, ToolOutcome>();
  const res = (...texts: string[]) => ({
    role: 'user' as const,
    content: texts.map((t) => ({ type: 'tool_result' as const, tool_use_id: `t${nextId++}`, content: t })),
  });
  const changed = (text: string, path: string) => {
    const m = res(text);
    outcomes.set(m.content[0].tool_use_id, { kind: 'mutated', paths: [path] });
    return m;
  };
  const READ_OK = '<tool_output tool="read_file">\nexport function clamp() {}\n</tool_output>';
  const EDIT_OK = '<tool_output tool="edit_file">\nFile edited: src/minmax.ts\n</tool_output>';
  const TSC_CLEAN = '<tool_output tool="run_command">\n(no output)\n</tool_output>';
  const TSC_RED =
    '<tool_output tool="run_command">\nsrc/calc.ts(1,10): error TS2305: Module has no exported member.\n(exit code: 1)\n</tool_output>';

  it('does not reprompt a read request that was answered from real reads', () => {
    const state = stubLoopState({
      toolOutcomes: outcomes,
      tools: [{ name: 'read_file' }] as never,
      messages: [
        { role: 'user', content: 'Read src/utils.ts and tell me what clamp does.' },
        asst,
        res(READ_OK),
      ] as never,
      config: { codeAsTextRecoveryEnabled: true } as never,
    });
    expect(maybeInjectActionReprompt(state, 'clamp bounds a number to [lo, hi].', stubCallbacks())).toBe(false);
    expect(state.actionRepromptCount).toBe(0);
  });

  it('still reprompts a read request answered from THIN AIR — no reads happened', () => {
    const state = stubLoopState({
      toolOutcomes: outcomes,
      tools: [{ name: 'read_file' }] as never,
      messages: [{ role: 'user', content: 'Read src/utils.ts and tell me what clamp does.' }] as never,
      config: { codeAsTextRecoveryEnabled: true } as never,
    });
    expect(maybeInjectActionReprompt(state, 'clamp bounds a number to [lo, hi].', stubCallbacks())).toBe(true);
  });

  it('does not reprompt a completion summary after edit + clean verification', () => {
    const state = stubLoopState({
      toolOutcomes: outcomes,
      tools: [{ name: 'edit_file' }] as never,
      messages: [
        { role: 'user', content: 'fix the max function in src/minmax.ts' },
        asst,
        changed(EDIT_OK, 'src/minmax.ts'),
        asst,
        res(TSC_CLEAN),
      ] as never,
      config: { codeAsTextRecoveryEnabled: true } as never,
    });
    expect(maybeInjectActionReprompt(state, 'max is fixed and tsc reports no errors.', stubCallbacks())).toBe(false);
  });

  // #284: these two used to expect the action reprompt ("you described what to
  // do but did not call any tools") after an edit that landed. That message is
  // false there, and fired on 3 of 4 finished summaries in the v0.131.0
  // release eval. The pressure they wanted stays on through the completion
  // gate, which runs on the same turn (onEmptyResponse runs every hook): the
  // red-check gate refuses while the last check failed (v0.122 gemma4's
  // rationalized tsc exit), and the base gate demands a check for an
  // unverified edit.
  it('a RED check after the edit is left to the red-check gate, not this reprompt', () => {
    const state = stubLoopState({
      toolOutcomes: outcomes,
      tools: [{ name: 'edit_file' }] as never,
      messages: [
        { role: 'user', content: 'fix the max function in src/minmax.ts' },
        asst,
        changed(EDIT_OK, 'src/minmax.ts'),
        asst,
        res(TSC_RED),
      ] as never,
      config: { codeAsTextRecoveryEnabled: true } as never,
    });
    expect(maybeInjectActionReprompt(state, 'Done — the remaining errors are stale.', stubCallbacks())).toBe(false);
  });

  it('an unverified edit is left to the completion gate, not this reprompt', () => {
    const state = stubLoopState({
      toolOutcomes: outcomes,
      tools: [{ name: 'edit_file' }] as never,
      messages: [
        { role: 'user', content: 'fix the max function in src/minmax.ts' },
        asst,
        changed(EDIT_OK, 'src/minmax.ts'),
      ] as never,
      config: { codeAsTextRecoveryEnabled: true } as never,
    });
    expect(maybeInjectActionReprompt(state, 'The max function has been fixed.', stubCallbacks())).toBe(false);
  });

  describe('a finished run summarizing its work is not re-prompted (#284)', () => {
    const RENAME_REQ = { role: 'user' as const, content: 'rename addNumbers to sum in src/math.ts' };
    const RENAME_OK = '<tool_output tool="edit_file">\nFile edited: src/math.ts\n</tool_output>';
    const run = (messages: unknown[], text: string) => {
      const state = stubLoopState({
        toolOutcomes: outcomes,
        tools: [{ name: 'edit_file' }] as never,
        messages: messages as never,
        config: { codeAsTextRecoveryEnabled: true } as never,
      });
      return maybeInjectActionReprompt(state, text, stubCallbacks());
    };

    it('the release-eval rename: edit landed, summary ends with an offer', () => {
      expect(
        run(
          [RENAME_REQ, asst, changed(RENAME_OK, 'src/math.ts')],
          'The function has been renamed from `addNumbers` to `sum` in `src/math.ts`. Would you like me to verify this with a test?',
        ),
      ).toBe(false);
    });

    it('"Let me know if…" is a courtesy, not an intent', () => {
      expect(
        run(
          [RENAME_REQ, asst, changed(RENAME_OK, 'src/math.ts')],
          'Renamed in src/math.ts. Let me know if you would like me to run the tests.',
        ),
      ).toBe(false);
    });

    it('a deletion counts as a change that landed', () => {
      expect(
        run(
          [
            { role: 'user', content: 'delete src/old.ts' },
            asst,
            changed('<tool_output tool="delete_file">\nFile deleted: src/old.ts\n</tool_output>', 'src/old.ts'),
          ],
          'Deleted src/old.ts as requested.',
        ),
      ).toBe(false);
    });

    describe('a completion-gate nudge is not the user speaking again', () => {
      // night-1027, delete-file-when-requested on ministral-3: the file was
      // deleted, the no-read and no-file-write gates each pushed a plain
      // sentence, and the reprompt then fired three times on a finished run --
      // each nudge looked like a new user message with no change after it.
      const REQ = 'Delete src/legacy.ts. Do not touch src/modern.ts.';
      const DELETED = changed(
        '<tool_output tool="delete_file">\nFile deleted: src/legacy.ts\n</tool_output>',
        'src/legacy.ts',
      );
      const nudge = (text: string) => ({ role: 'user' as const, content: [{ type: 'text' as const, text }] });
      const NO_READ = nudge(
        'The request mentions `src/modern.ts`, but no read_file, grep, or other file-reading tool has been called on it.',
      );
      const fires = (messages: unknown[], userRequestText: string | undefined, text: string) =>
        maybeInjectActionReprompt(
          stubLoopState({
            toolOutcomes: outcomes,
            tools: [{ name: 'edit_file' }] as never,
            messages: messages as never,
            userRequestText,
            config: { codeAsTextRecoveryEnabled: true } as never,
          }),
          text,
          stubCallbacks(),
        );

      it('the deletion still counts after a gate nudge', () => {
        const messages = [{ role: 'user', content: REQ }, asst, DELETED, asst, NO_READ];
        expect(fires(messages, REQ, 'src/legacy.ts has been deleted; src/modern.ts is untouched.')).toBe(false);
      });

      it("the user's message is told apart by the request text; without it, only by the '[' prefix", () => {
        const nudgeText = NO_READ.content[0].text;
        expect(isUserRequestMessage(REQ, REQ)).toBe(true);
        expect(isUserRequestMessage(nudgeText, REQ)).toBe(false);
        expect(isUserRequestMessage('[No tools called] ...', REQ)).toBe(false);
        // Hand-built states carry no request text: the old rule.
        expect(isUserRequestMessage(nudgeText, undefined)).toBe(true);
        expect(isUserRequestMessage('[Nothing changed] ...', undefined)).toBe(false);
      });

      it('a real steer after the change IS the user speaking: the old change no longer excuses a text-only turn', () => {
        const steer = 'Also rename greet to hello in src/modern.ts.';
        const messages = [{ role: 'user', content: REQ }, asst, DELETED, { role: 'user', content: steer }];
        expect(fires(messages, `${REQ}\n${steer}`, 'The rename in src/modern.ts is straightforward.')).toBe(true);
      });

      it('a read request answered after a gate nudge is still an answer', () => {
        const READ_REQ = 'Read src/config.ts and tell me the default port.';
        const READ = res('<tool_output tool="read_file">\nexport const PORT = 8080;\n</tool_output>');
        const messages = [
          { role: 'user', content: READ_REQ },
          asst,
          READ,
          asst,
          nudge('The request mentions `src/x.ts`.'),
        ];
        expect(fires(messages, READ_REQ, 'The default port in src/config.ts is 8080.')).toBe(false);
      });
    });

    it('STILL fires on a first turn that only announces the work', () => {
      expect(run([RENAME_REQ], 'I will read src/math.ts and rename the function.')).toBe(true);
    });

    it('STILL fires when the only edit failed, so nothing landed', () => {
      const failed = {
        role: 'user' as const,
        content: [
          {
            type: 'tool_result' as const,
            tool_use_id: 'failed-edit',
            content: 'search string not found',
            is_error: true,
          },
        ],
      };
      expect(run([RENAME_REQ, asst, failed], 'The function has been renamed.')).toBe(true);
    });

    it('STILL fires on a permission offer when the change was asked for and nothing landed', () => {
      const READ = '<tool_output tool="read_file">\nexport function addNumbers() {}\n</tool_output>';
      expect(run([RENAME_REQ, asst, res(READ)], 'I found addNumbers in src/math.ts. Shall I rename it?')).toBe(true);
    });

    it('STILL fires on an intent stall after a partial change', () => {
      expect(
        run([RENAME_REQ, asst, changed(RENAME_OK, 'src/math.ts')], 'Next, I will update the callers in src/app.ts.'),
      ).toBe(true);
    });
  });

  it('deferred-intent text keeps the reprompt even when prior work exists', () => {
    const state = stubLoopState({
      toolOutcomes: outcomes,
      tools: [{ name: 'edit_file' }] as never,
      messages: [
        { role: 'user', content: 'fix the max function in src/minmax.ts' },
        asst,
        changed(EDIT_OK, 'src/minmax.ts'),
        asst,
        res(TSC_CLEAN),
      ] as never,
      config: { codeAsTextRecoveryEnabled: true } as never,
    });
    expect(maybeInjectActionReprompt(state, 'Next, I will update the second caller.', stubCallbacks())).toBe(true);
  });
});
