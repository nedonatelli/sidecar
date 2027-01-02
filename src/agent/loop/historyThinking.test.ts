import { describe, it, expect } from 'vitest';
import type { ChatMessage } from '../../ollama/types.js';
import {
  HISTORY_THINKING_MAX_CHARS,
  HISTORY_THINKING_TURNS,
  historyThinkingBlock,
  pruneHistoryThinking,
  withoutHistoryThinking,
} from './historyThinking.js';

// #685: a turn's reasoning stays in history, bounded per turn and in turns.

describe('historyThinkingBlock', () => {
  it('stores nothing for empty or blank reasoning', () => {
    expect(historyThinkingBlock(undefined)).toBeUndefined();
    expect(historyThinkingBlock('')).toBeUndefined();
    expect(historyThinkingBlock('  \n ')).toBeUndefined();
  });

  it('keeps short reasoning whole, trimmed', () => {
    expect(historyThinkingBlock('  Read the test first.\n')).toEqual({
      type: 'thinking',
      thinking: 'Read the test first.',
    });
  });

  it('keeps only the end of long reasoning, where the decision is, and says how much was cut', () => {
    const start = 'S'.repeat(5_000);
    const end = 'E'.repeat(HISTORY_THINKING_MAX_CHARS);
    const block = historyThinkingBlock(start + end)!;
    expect(block.thinking).toBe(`[… 5000 chars of earlier reasoning omitted]\n${end}`);
    expect(block.thinking).not.toContain('S');
  });
});

function assistant(thinking: string | undefined, text = ''): ChatMessage {
  return {
    role: 'assistant',
    content: [
      ...(thinking !== undefined ? [{ type: 'thinking' as const, thinking }] : []),
      ...(text ? [{ type: 'text' as const, text }] : []),
    ],
  };
}

describe('pruneHistoryThinking', () => {
  it(`keeps the reasoning of the latest ${HISTORY_THINKING_TURNS} turns and removes the rest`, () => {
    const messages: ChatMessage[] = [{ role: 'user', content: 'task' }];
    for (let i = 0; i < HISTORY_THINKING_TURNS + 2; i++) {
      messages.push(assistant(`r${i}`, `t${i}`));
      messages.push({ role: 'user', content: `result ${i}` });
    }
    const freed = pruneHistoryThinking(messages);
    expect(freed).toBe(4); // 'r0' and 'r1'
    const kept = messages.flatMap((m) =>
      typeof m.content === 'string' ? [] : m.content.filter((b) => b.type === 'thinking'),
    );
    expect(kept.map((b) => (b as { thinking: string }).thinking)).toEqual(['r2', 'r3', 'r4', 'r5']);
    // The text of the pruned turns stays.
    expect(messages[1]).toEqual({ role: 'assistant', content: [{ type: 'text', text: 't0' }] });
  });

  it('leaves a reasoning-only turn in place with empty content, so indexes into the history hold', () => {
    const messages: ChatMessage[] = [assistant('old'), assistant('a'), assistant('b')];
    pruneHistoryThinking(messages, 2);
    expect(messages).toHaveLength(3);
    expect(messages[0]).toEqual({ role: 'assistant', content: [] });
  });

  it('counts only turns that carry reasoning', () => {
    const messages: ChatMessage[] = [assistant('keep'), assistant(undefined, 'no reasoning here')];
    expect(pruneHistoryThinking(messages, 1)).toBe(0);
    expect(messages[0]).toEqual(assistant('keep'));
  });
});

describe('withoutHistoryThinking', () => {
  it('returns the same array when there is nothing to remove', () => {
    const messages: ChatMessage[] = [{ role: 'user', content: 'hi' }, assistant(undefined, 'hello')];
    expect(withoutHistoryThinking(messages)).toBe(messages);
  });

  it('removes thinking blocks and keeps the rest of the turn', () => {
    const out = withoutHistoryThinking([assistant('why', 'answer')]);
    expect(out).toEqual([{ role: 'assistant', content: [{ type: 'text', text: 'answer' }] }]);
  });

  it('drops an assistant turn left with nothing, and one already empty', () => {
    const out = withoutHistoryThinking([
      { role: 'user', content: 'task' },
      assistant('only reasoning'),
      { role: 'assistant', content: [] },
      { role: 'user', content: '[No action taken] act now' },
    ]);
    expect(out).toEqual([
      { role: 'user', content: 'task' },
      { role: 'user', content: '[No action taken] act now' },
    ]);
  });

  it('does not change the messages it was given', () => {
    const messages: ChatMessage[] = [assistant('why', 'answer')];
    withoutHistoryThinking(messages);
    expect(messages[0]).toEqual(assistant('why', 'answer'));
  });
});
