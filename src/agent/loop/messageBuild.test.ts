import { describe, it, expect } from 'vitest';
import { stubLoopState } from './testHelpers.js';
import { pushAssistantMessage, pushToolResultsMessage, accountToolTokens, capToolResults } from './messageBuild.js';
import type { ToolUseContentBlock, ToolResultContentBlock } from '../../ollama/types.js';
import { HISTORY_THINKING_TURNS } from './historyThinking.js';

// ---------------------------------------------------------------------------
// Tests for messageBuild.ts (loop helper hardening).
//
// Three tiny helpers that wrap message-push + char-accounting. All
// pure over state.messages / state.totalChars; no side effects beyond
// mutation of those two fields. Branch coverage targets:
//
//   - pushAssistantMessage: empty turn, text-only, tool-use-only,
//     text + tool_use, multiple tool_use blocks
//   - pushToolResultsMessage: appends a user-role message
//   - accountToolTokens: sums both sides into state.totalChars
// ---------------------------------------------------------------------------

function toolUse(name: string, input: Record<string, unknown> = {}): ToolUseContentBlock {
  return { type: 'tool_use', id: `tu-${name}`, name, input };
}

function toolResult(toolUseId: string, content: string, isError = false): ToolResultContentBlock {
  return { type: 'tool_result', tool_use_id: toolUseId, content, is_error: isError };
}

describe('pushAssistantMessage', () => {
  it('does not push anything when both text AND tool-uses are empty', () => {
    const state = stubLoopState();
    pushAssistantMessage(state, '', []);
    expect(state.messages).toHaveLength(0);
  });

  it('does not push anything for blank reasoning alone', () => {
    const state = stubLoopState();
    pushAssistantMessage(state, '', [], '  \n');
    expect(state.messages).toHaveLength(0);
    expect(state.totalChars).toBe(0);
  });

  // #685: the turn's reasoning stays in history.
  it('stores the reasoning first, before the text and tool calls, and counts it', () => {
    const state = stubLoopState();
    const tu = toolUse('read_file', { path: 'a.ts' });
    pushAssistantMessage(state, 'Reading it.', [tu], 'The bug is in a.ts.');
    expect(state.messages[0].content).toEqual([
      { type: 'thinking', thinking: 'The bug is in a.ts.' },
      { type: 'text', text: 'Reading it.' },
      tu,
    ]);
    expect(state.totalChars).toBe('The bug is in a.ts.'.length);
  });

  it('stores a reasoning-only turn (a held-back thinking-only turn)', () => {
    const state = stubLoopState();
    pushAssistantMessage(state, '', [], 'Long plan.');
    expect(state.messages).toEqual([{ role: 'assistant', content: [{ type: 'thinking', thinking: 'Long plan.' }] }]);
  });

  it(`keeps reasoning on the latest ${HISTORY_THINKING_TURNS} turns only, and takes the pruned chars off`, () => {
    const state = stubLoopState();
    for (let i = 0; i < HISTORY_THINKING_TURNS + 1; i++) pushAssistantMessage(state, `t${i}`, [], `reason${i}`);
    const withThinking = state.messages.filter(
      (m) => typeof m.content !== 'string' && m.content.some((b) => b.type === 'thinking'),
    );
    expect(withThinking).toHaveLength(HISTORY_THINKING_TURNS);
    expect(state.messages[0].content).toEqual([{ type: 'text', text: 't0' }]);
    // Five 7-char reasonings counted, the pruned one taken back off.
    expect(state.totalChars).toBe(HISTORY_THINKING_TURNS * 'reason0'.length);
  });

  it('pushes a text-only assistant message', () => {
    const state = stubLoopState();
    pushAssistantMessage(state, 'Hello there.', []);
    expect(state.messages).toHaveLength(1);
    expect(state.messages[0].role).toBe('assistant');
    expect(state.messages[0].content).toEqual([{ type: 'text', text: 'Hello there.' }]);
  });

  it('pushes tool-uses only (empty text)', () => {
    const state = stubLoopState();
    const tu = toolUse('read_file', { path: 'a.ts' });
    pushAssistantMessage(state, '', [tu]);
    expect(state.messages).toHaveLength(1);
    expect(state.messages[0].content).toEqual([tu]);
  });

  it('pushes text + tool-uses in order (text first)', () => {
    const state = stubLoopState();
    const tu1 = toolUse('read_file', { path: 'a.ts' });
    const tu2 = toolUse('grep', { pattern: 'foo' });
    pushAssistantMessage(state, 'Reasoning first.', [tu1, tu2]);
    const content = state.messages[0].content;
    expect(Array.isArray(content)).toBe(true);
    expect((content as Array<{ type: string }>)[0]).toEqual({ type: 'text', text: 'Reasoning first.' });
    expect((content as Array<{ type: string }>)[1]).toBe(tu1);
    expect((content as Array<{ type: string }>)[2]).toBe(tu2);
  });

  it('leaves prior messages in place when appending', () => {
    const state = stubLoopState({
      messages: [{ role: 'user', content: 'hi' }],
    });
    pushAssistantMessage(state, 'hello', []);
    expect(state.messages).toHaveLength(2);
    expect(state.messages[0].role).toBe('user');
    expect(state.messages[1].role).toBe('assistant');
  });
});

describe('pushToolResultsMessage', () => {
  it('wraps tool results in a user-role message', () => {
    const state = stubLoopState();
    const results = [toolResult('tu-1', 'ok'), toolResult('tu-2', 'done')];
    pushToolResultsMessage(state, results);
    expect(state.messages).toHaveLength(1);
    expect(state.messages[0].role).toBe('user');
    expect(state.messages[0].content).toBe(results);
  });

  it('accepts an empty results list (still pushes a user turn)', () => {
    // This isn't a use case the loop invokes — if there are no tool
    // uses there should be no results call — but the helper doesn't
    // guard and test pins current behavior.
    const state = stubLoopState();
    pushToolResultsMessage(state, []);
    expect(state.messages).toHaveLength(1);
    expect(state.messages[0].content).toEqual([]);
  });
});

describe('accountToolTokens', () => {
  it('adds both tool-use and tool-result content sizes to state.totalChars', () => {
    // Delegates sizing to `getContentLength` (covered in types.test.ts);
    // this test pins that BOTH sides get accounted, without depending on
    // the exact byte formula inside `getContentLength`.
    const state = stubLoopState({ totalChars: 100 });
    const tu = toolUse('read_file', { path: 'a.ts' });
    const tr = toolResult(tu.id, 'file content here');

    const beforeOnlyUse = stubLoopState({ totalChars: 100 });
    accountToolTokens(beforeOnlyUse, [tu], []);
    const deltaUseOnly = beforeOnlyUse.totalChars - 100;

    const beforeOnlyResult = stubLoopState({ totalChars: 100 });
    accountToolTokens(beforeOnlyResult, [], [tr]);
    const deltaResultOnly = beforeOnlyResult.totalChars - 100;

    accountToolTokens(state, [tu], [tr]);
    expect(state.totalChars).toBe(100 + deltaUseOnly + deltaResultOnly);
    expect(deltaUseOnly).toBeGreaterThan(0);
    expect(deltaResultOnly).toBeGreaterThan(0);
  });

  it('is a no-op for empty tool-use + tool-result arrays', () => {
    const state = stubLoopState({ totalChars: 500 });
    accountToolTokens(state, [], []);
    expect(state.totalChars).toBe(500);
  });

  it('accumulates across multiple calls within the same turn', () => {
    const state = stubLoopState();
    const tu1 = toolUse('read_file', { path: 'a' });
    const tu2 = toolUse('grep', { pattern: 'x' });
    accountToolTokens(state, [tu1], []);
    const after1 = state.totalChars;
    accountToolTokens(state, [tu2], []);
    expect(state.totalChars).toBeGreaterThan(after1);
  });
});

describe('capToolResults', () => {
  it('returns results unchanged when content fits within maxTokens', () => {
    const tu = toolUse('read_file', { path: 'a.ts' });
    const tr = toolResult(tu.id, 'short content');
    const out = capToolResults([tr], [tu], 100_000);
    expect(out).toHaveLength(1);
    expect(out[0]).toBe(tr);
  });

  it('truncates content when it exceeds maxTokens', () => {
    const tu = toolUse('read_file', { path: 'big.ts' });
    const longContent = 'x'.repeat(200_000);
    const tr = toolResult(tu.id, longContent);
    const out = capToolResults([tr], [tu], 1000);
    expect(out[0]).not.toBe(tr);
    expect((out[0].content as string).length).toBeLessThan(longContent.length);
  });

  it('returns the original object reference when no truncation needed', () => {
    const tu = toolUse('grep', {});
    const tr = toolResult(tu.id, 'tiny');
    const out = capToolResults([tr], [tu], 50_000);
    expect(out[0]).toBe(tr);
  });

  it('handles results with no matching pending tool use (name undefined)', () => {
    const tr = toolResult('unknown-id', 'content');
    const out = capToolResults([tr], [], 100_000);
    expect(out[0]).toBe(tr);
  });

  it('handles empty arrays', () => {
    expect(capToolResults([], [], 1000)).toEqual([]);
  });
});
