import type { ChatMessage, ThinkingContentBlock } from '../../ollama/types.js';

// ---------------------------------------------------------------------------
// A turn's reasoning, kept in history (#685).
//
// The reasoning a model wrote before it acted used to be thrown away when the
// turn ended. A model whose chat format shows earlier turns' reasoning back
// to it (qwen3.8 on Ollama renders a <think> block on EVERY earlier assistant
// turn, filled from that message's `thinking`) then saw an empty block on
// every turn: no record of why it made its last tool call, so each turn
// worked the task out again from nothing.
//
// Kept bounded two ways, because one turn's reasoning can run to 80K chars:
// each turn keeps only the END of its reasoning (where the decision is), and
// only the last few turns keep theirs at all.
// ---------------------------------------------------------------------------

/** The most of one turn's reasoning kept in history; the end is kept. */
export const HISTORY_THINKING_MAX_CHARS = 12_000;

/** How many of the latest assistant turns keep their reasoning in history. */
export const HISTORY_THINKING_TURNS = 4;

/**
 * The thinking block to store for a turn's reasoning: the reasoning trimmed,
 * and past {@link HISTORY_THINKING_MAX_CHARS} only its end, with a note of
 * how much was cut. Undefined for empty reasoning.
 */
export function historyThinkingBlock(thinking: string | undefined): ThinkingContentBlock | undefined {
  const trimmed = thinking?.trim();
  if (!trimmed) return undefined;
  if (trimmed.length <= HISTORY_THINKING_MAX_CHARS) return { type: 'thinking', thinking: trimmed };
  const omitted = trimmed.length - HISTORY_THINKING_MAX_CHARS;
  return {
    type: 'thinking',
    thinking: `[… ${omitted} chars of earlier reasoning omitted]\n${trimmed.slice(-HISTORY_THINKING_MAX_CHARS)}`,
  };
}

/**
 * Remove the thinking blocks of all but the latest `keepTurns` assistant
 * messages that carry one. A message whose only block was its thinking keeps
 * an empty content array rather than being removed: other code holds indexes
 * into the history. Returns the characters removed.
 */
export function pruneHistoryThinking(messages: ChatMessage[], keepTurns: number = HISTORY_THINKING_TURNS): number {
  let kept = 0;
  let freed = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role !== 'assistant' || typeof msg.content === 'string') continue;
    if (!msg.content.some((b) => b.type === 'thinking')) continue;
    if (kept < keepTurns) {
      kept += 1;
      continue;
    }
    for (const b of msg.content) if (b.type === 'thinking') freed += b.thinking.length;
    messages[i] = { ...msg, content: msg.content.filter((b) => b.type !== 'thinking') };
  }
  return freed;
}

/**
 * The history as a backend that cannot take SideCar's stored reasoning sends
 * it: thinking blocks removed, and an assistant message left with nothing
 * removed too. Anthropic and Bedrock need reasoning replayed with the
 * signature it came with, which SideCar does not keep, and reject an empty
 * message. Returns the input array itself when it holds no thinking block.
 */
export function withoutHistoryThinking(messages: ChatMessage[]): ChatMessage[] {
  const hasThinking = (m: ChatMessage) => typeof m.content !== 'string' && m.content.some((b) => b.type === 'thinking');
  const isEmptyAssistant = (m: ChatMessage) =>
    m.role === 'assistant' && typeof m.content !== 'string' && m.content.length === 0;
  if (!messages.some((m) => hasThinking(m) || isEmptyAssistant(m))) return messages;
  const out: ChatMessage[] = [];
  for (const m of messages) {
    const stripped =
      typeof m.content === 'string' || !hasThinking(m)
        ? m
        : { ...m, content: m.content.filter((b) => b.type !== 'thinking') };
    if (isEmptyAssistant(stripped)) continue;
    out.push(stripped);
  }
  return out;
}
