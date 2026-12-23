import type { ChatMessage } from './types.js';

/**
 * Pair every tool call with its result before a request is sent, on every backend (#642).
 *
 * Anthropic and Bedrock check the pairing strictly; OpenAI-compatible APIs
 * reject a tool message with no preceding call and a call with no result;
 * Ollama renders either into the prompt as if it were real. This was the
 * Anthropic backend's own repair until #642.
 *
 * Anthropic 400s ("tool_use ids were found without tool_result blocks
 * immediately after") when an assistant tool_use is not answered by a
 * tool_result in the very next message. Dangles are real in long histories:
 * an aborted loop run can end on an unanswered call, and history threading
 * (multi-turn evals, session restore) then buries it under the next user
 * message — found live 2026-07-24 as four opaque API-UNAVAIL evals (a
 * synthesized fence_write_1 call separated from its result). Ollama tolerates
 * the shape, so it ships silently until a cloud backend rejects it.
 *
 * For each dangling id, a synthetic tool_result ("[result unavailable — the
 * call was interrupted before completing]") is inserted immediately after,
 * merged into an existing adjacent tool_result carrier when one exists.
 * Disclosed via console.warn so the dangle SOURCE stays observable — this is
 * a safety net, not a license for upstream code to emit broken pairs.
 */
export function repairDanglingToolUses(messages: ChatMessage[]): ChatMessage[] {
  let out: ChatMessage[] | null = null;
  // Pass 1 — ORPHANED RESULTS: a tool_result whose id has no tool_use in the
  // previous assistant message (the mirror 400: "unexpected tool_use_id found
  // in tool_result blocks"). Found live 2026-07-25, again on a synthesized
  // fence_write id: compaction can summarize away the assistant half of a
  // pair while the result half survives at the kept boundary — including
  // results this very repair inserted on an earlier request. The orphan is
  // downgraded to a text block so its information survives without violating
  // the pairing schema; both passes together make the invariant total.
  for (let i = 0; i < messages.length; i++) {
    const msg = (out ?? messages)[i];
    if (msg.role !== 'user' || !Array.isArray(msg.content)) continue;
    const prev = (out ?? messages)[i - 1];
    const prevIds = new Set<string>(
      prev && prev.role === 'assistant' && Array.isArray(prev.content)
        ? prev.content.filter((b) => b.type === 'tool_use').map((b) => (b as { id: string }).id)
        : [],
    );
    const orphans = msg.content.filter(
      (b) => b.type === 'tool_result' && !prevIds.has((b as { tool_use_id: string }).tool_use_id),
    );
    if (orphans.length === 0) continue;
    // eslint-disable-next-line no-console -- deliberate: orphan sources must stay visible
    console.warn(
      `[tool-pairing] downgraded ${orphans.length} orphaned tool_result(s): ${orphans
        .map((b) => (b as { tool_use_id: string }).tool_use_id)
        .join(', ')}`,
    );
    out ??= messages.slice();
    out[i] = {
      ...msg,
      // Order: the results that stay, then the downgraded text, then the rest.
      // Anthropic refuses a message whose tool_result blocks do not come first
      // (#642), and the old result still reads before the new request.
      content: [
        ...msg.content.filter((b) => b.type === 'tool_result' && !orphans.includes(b)),
        ...orphans.map((b) => {
          const inner = (b as { content?: unknown }).content;
          const text = typeof inner === 'string' ? inner : JSON.stringify(inner ?? '');
          return {
            type: 'text' as const,
            text: `[earlier tool result]
${text.slice(0, 2000)}`,
          };
        }),
        ...msg.content.filter((b) => b.type !== 'tool_result'),
      ] as ChatMessage['content'],
    };
  }
  // Pass 2 — DANGLING USES (original repair).
  for (let i = 0; i < messages.length; i++) {
    const msg = (out ?? messages)[i];
    if (msg.role !== 'assistant' || !Array.isArray(msg.content)) continue;
    const ids = msg.content.filter((b) => b.type === 'tool_use').map((b) => (b as { id: string }).id);
    if (ids.length === 0) continue;
    const next = (out ?? messages)[i + 1];
    const answered = new Set<string>(
      next && next.role === 'user' && Array.isArray(next.content)
        ? next.content.filter((b) => b.type === 'tool_result').map((b) => (b as { tool_use_id: string }).tool_use_id)
        : [],
    );
    const missing = ids.filter((id) => !answered.has(id));
    if (missing.length === 0) continue;
    // eslint-disable-next-line no-console -- deliberate: dangle sources must stay visible
    console.warn(`[tool-pairing] repaired ${missing.length} dangling tool_use id(s): ${missing.join(', ')}`);
    out ??= messages.slice();
    const synthetic = missing.map((id) => ({
      type: 'tool_result' as const,
      tool_use_id: id,
      content: '[result unavailable — the call was interrupted before completing]',
    }));
    if (next && next.role === 'user' && Array.isArray(next.content) && answered.size > 0) {
      out[i + 1] = { ...next, content: [...synthetic, ...next.content] as ChatMessage['content'] };
    } else {
      out.splice(i + 1, 0, { role: 'user', content: synthetic as unknown as ChatMessage['content'] });
      i++; // skip the message we just inserted
    }
  }
  return out ?? messages;
}
