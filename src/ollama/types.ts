// Content block types

export interface TextContentBlock {
  type: 'text';
  text: string;
}

export interface ImageContentBlock {
  type: 'image';
  source: {
    type: 'base64';
    media_type: 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp';
    data: string;
  };
}

export interface ToolUseContentBlock {
  type: 'tool_use';
  id: string;
  name: string;
  input: Record<string, unknown>;
  /**
   * Populated when the backend received structured tool input that failed
   * to parse as JSON (truncated stream, malformed delta, etc). The
   * executor surfaces this as an explicit error tool_result so the agent
   * sees "your tool input was malformed, here's the raw text, please
   * retry" instead of silently calling the tool with `{}`.
   */
  _malformedInputRaw?: string;
  /**
   * Set by the loop when the call must not run because the turn that carried
   * it did not finish (#164 ML-15): cut off at the output limit mid-call, or
   * the stream ended without its completion signal. The executor returns this
   * as the call's error result without running anything.
   */
  _withheldReason?: string;
  /**
   * Provider data the model attached to this call that must be sent back
   * with it on the next request -- the OpenAI-compatible `extra_content`,
   * where Gemini 3 puts its `thought_signature`. Without it Google rejects
   * the second request of every tool-using run. Only the OpenAI-compatible
   * backend reads or sends it.
   */
  extraContent?: Record<string, unknown>;
}

export interface ToolResultContentBlock {
  type: 'tool_result';
  tool_use_id: string;
  content: string;
  is_error?: boolean;
}

export interface ThinkingContentBlock {
  type: 'thinking';
  thinking: string;
}

export type ContentBlock =
  | TextContentBlock
  | ImageContentBlock
  | ToolUseContentBlock
  | ToolResultContentBlock
  | ThinkingContentBlock;

// Tool definition (sent to API)
export interface ToolDefinition {
  name: string;
  description: string;
  input_schema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
  /**
   * When true, repeated calls with the same arguments may return different
   * results (e.g. `read_file` after an edit, `git_diff` after a commit).
   * The prompt pruner skips deduplication for these tools so the agent always
   * sees fresh output rather than a back-reference to a stale prior result.
   *
   * Replaces the hardcoded `DEDUP_EXEMPT_TOOLS` set in `promptPruner.ts`.
   */
  nondeterministicOutput?: boolean;
  /**
   * When true, this tool's result is trusted, pre-built HTML (a rendered chart
   * or DB table) that the chat webview may inject as markup. The webview renders
   * HTML ONLY for tools carrying this flag — arbitrary tool output that merely
   * *contains* HTML/SVG (e.g. `read_file` on a `.svg`) is shown as text, closing
   * a UI-spoofing injection surface. Set only on `render_viz`, `db_query`,
   * `db_execute`.
   */
  producesHtml?: boolean;
}

// Messages
export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string | ContentBlock[];
}

// Utility functions
/**
 * Maximum size for tool result content when persisting messages.
 * Keeps storage manageable while preserving enough context to be useful.
 */
const MAX_PERSISTED_TOOL_RESULT = 2000;

/**
 * Serialize message content for persistence, preserving structure.
 * Unlike getContentText(), this keeps tool_use, tool_result, and thinking
 * blocks so conversations can be fully restored when switching sessions.
 *
 * - Images are stripped (base64 data is too large for storage)
 * - Tool results are truncated to MAX_PERSISTED_TOOL_RESULT chars
 * - Everything else is kept as-is
 */
export function serializeContent(content: string | ContentBlock[]): string | ContentBlock[] {
  if (typeof content === 'string') return content;

  const serialized: ContentBlock[] = [];
  for (const block of content) {
    switch (block.type) {
      case 'image':
        // Drop base64 image data — too large for persistent storage
        break;
      case 'tool_result':
        // Truncate large tool results but preserve the block
        serialized.push({
          ...block,
          content:
            block.content.length > MAX_PERSISTED_TOOL_RESULT
              ? block.content.slice(0, MAX_PERSISTED_TOOL_RESULT) + '\n... (truncated)'
              : block.content,
        });
        break;
      default:
        serialized.push(block);
        break;
    }
  }

  // If only text blocks remain, flatten to string for compact storage
  if (serialized.length === 1 && serialized[0].type === 'text') {
    return serialized[0].text;
  }
  return serialized;
}

export function getContentText(content: string | ContentBlock[]): string {
  if (typeof content === 'string') return content;
  return content
    .filter((b): b is TextContentBlock => b.type === 'text')
    .map((b) => b.text)
    .join('\n');
}

export function getContentLength(content: string | ContentBlock[]): number {
  if (typeof content === 'string') return content.length;
  return content.reduce((sum, block) => {
    if (block.type === 'text') return sum + block.text.length;
    if (block.type === 'tool_result') return sum + block.content.length;
    if (block.type === 'tool_use') return sum + block.name.length + estimateInputSize(block.input);
    if (block.type === 'image') {
      // Images travel as base64. A single 10KB image used to be counted
      // as a flat 100 chars — so vision queries would silently blow the
      // token budget because compression never triggered. base64 is
      // ~33% overhead over raw bytes, so dividing by 4 and multiplying
      // by 3 is close enough to raw payload bytes for budgeting
      // purposes. (We intentionally do NOT use the real tokenizer: this
      // is an input-size proxy, not an exact token count.)
      return sum + Math.ceil((block.source.data.length * 3) / 4);
    }
    // `thinking` and any future block types: small fixed weight so
    // they count, without dominating. Thinking blocks produce
    // structured metadata in the stream, not bulk text.
    return sum + 100;
  }, 0);
}

/** Estimate the character size of a tool input object without JSON.stringify. */
function estimateInputSize(input: Record<string, unknown>): number {
  // Top-level argument names are not counted (as before); nested keys are.
  return Object.values(input).reduce((n: number, v) => n + estimateValueSize(v, 1), 0);
}

/**
 * Size of one value, recursing into arrays and objects. String(v) on an
 * object is "[object Object]" -- 15 characters -- so a multi-edit input whose
 * edits array held kilobytes of code counted as almost nothing, and the
 * budget never saw it.
 */
function estimateValueSize(v: unknown, depth: number): number {
  if (typeof v === 'string') return v.length;
  if (typeof v === 'number' || typeof v === 'boolean') return 8;
  if (v === null || v === undefined || depth > 8) return 0;
  if (Array.isArray(v)) return v.reduce((n: number, x) => n + estimateValueSize(x, depth + 1), 0);
  if (typeof v === 'object') {
    let size = 0;
    for (const [k, x] of Object.entries(v)) size += k.length + estimateValueSize(x, depth + 1);
    return size;
  }
  return String(v).length;
}

// Stream events emitted by the client
export interface StreamTextEvent {
  type: 'text';
  text: string;
}

export interface StreamToolUseEvent {
  type: 'tool_use';
  toolUse: ToolUseContentBlock;
}

export interface StreamThinkingEvent {
  type: 'thinking';
  thinking: string;
}

export interface StreamStopEvent {
  type: 'stop';
  stopReason: string;
  /**
   * The provider's own reason, before it was mapped to `stopReason` (Ollama's
   * `done_reason`). For logs only: the loop decides on `stopReason` (#672).
   */
  providerStopReason?: string;
}

export interface StreamWarningEvent {
  type: 'warning';
  message: string;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  /**
   * Provider-reported exact cost in USD, when the backend ships it in
   * its `usage` response (OpenRouter does; others may follow). When
   * present, `spendTracker.record` uses this verbatim instead of
   * computing from its static price table — the reported number
   * accounts for per-account discounts, model-specific pricing tiers,
   * and cache bonuses the static table would miss. `undefined` means
   * the backend didn't report one; callers should fall back to the
   * table. Added in v0.64 chunk 5 (provider `usage` → spend pass-through).
   */
  costUsd?: number;
}

export interface StreamUsageEvent {
  type: 'usage';
  model: string;
  usage: TokenUsage;
}

/**
 * The backend received data that produced no other event yet: tool-call
 * arguments still arriving, or a provider ping. Carries nothing; it exists so
 * the loop's stall timer can tell a slow call from a dead connection (#564).
 */
export interface StreamKeepaliveEvent {
  type: 'keepalive';
}

export type StreamEvent =
  | StreamTextEvent
  | StreamToolUseEvent
  | StreamThinkingEvent
  | StreamStopEvent
  | StreamWarningEvent
  | StreamUsageEvent
  | StreamKeepaliveEvent;

// Anthropic Messages API types

export interface AnthropicContentBlock {
  type: 'text' | 'tool_use' | 'thinking';
  text?: string;
  thinking?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
}

export interface AnthropicResponse {
  id: string;
  type: 'message';
  role: 'assistant';
  model: string;
  content: AnthropicContentBlock[];
  stop_reason: 'end_turn' | 'max_tokens' | 'stop_sequence' | 'tool_use';
  usage: {
    input_tokens: number;
    output_tokens: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
  };
}

// Streaming event types
export interface AnthropicStreamEvent {
  type:
    | 'message_start'
    | 'content_block_start'
    | 'content_block_delta'
    | 'content_block_stop'
    | 'message_delta'
    | 'message_stop'
    | 'ping'
    | 'error';
  message?: AnthropicResponse;
  index?: number;
  content_block?: AnthropicContentBlock;
  delta?: {
    type: 'text_delta' | 'input_json_delta' | 'thinking_delta' | 'message_delta';
    text?: string;
    thinking?: string;
    partial_json?: string;
    stop_reason?: string;
  };
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_creation_input_tokens?: number;
    cache_read_input_tokens?: number;
  };
  error?: { type: string; message: string };
}
