import type { StreamEvent, ToolDefinition, ToolUseContentBlock } from './types.js';
import { logger } from '../system/logger.js';
import {
  abortableRead,
  parseThinkTags,
  parseTextToolCallsStream,
  flushTextToolCallsStream,
  createTextToolCallState,
  type ThinkTagState,
  type TextToolCallState,
} from './streamUtils.js';
import { getConfig } from '../config/settings.js';

/**
 * Shared OpenAI-compatible SSE stream reader.
 *
 * Factored out of OpenAIBackend.streamChat so every backend that speaks
 * the `/v1/chat/completions` dialect (OpenAI, Kickstand, OpenRouter,
 * LM Studio, vLLM, llama.cpp, text-generation-webui) can delegate the
 * tricky parts of stream parsing to one place. Handles:
 *
 *   - SSE framing (`data: ...` prefix, `[DONE]` sentinel)
 *   - Incremental `tool_calls` reconstruction, with or without an `index`
 *   - `<think>` tag parsing for thinking models that inline reasoning
 *   - Text-level tool-call interception for models that don't emit
 *     structured `tool_calls` blocks
 *   - `usage` event emission when the request included
 *     `stream_options: { include_usage: true }`
 *   - `finish_reason` → `StreamEvent.stop` translation
 *
 * Protocol quirks that differ between providers (auth headers, request
 * body shape, referrer headers, rate-limit headers) stay on the calling
 * backend — this helper only touches the response side.
 */

/**
 * Counter for synthesizing tool-call ids when the upstream server
 * omits them. Kept module-local so ids stay monotonic across requests
 * within a single session — different backends reusing the same helper
 * don't collide because the ids are local to an in-flight stream.
 */
let toolCallIdCounter = 0;

/**
 * The reasoning text in one stream delta, from whichever field the server
 * uses. `reasoning_content` and `reasoning` carry the same thing under
 * different names; OpenRouter sends `reasoning` AND `reasoning_details`
 * with the same text, so the structured form is read only when neither
 * plain field is present.
 */
export function reasoningText(delta: OpenAIChatChunk['choices'][number]['delta']): string {
  if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) return delta.reasoning_content;
  if (typeof delta.reasoning === 'string' && delta.reasoning) return delta.reasoning;
  if (Array.isArray(delta.reasoning_details)) {
    return delta.reasoning_details
      .map((d) => (typeof d?.text === 'string' ? d.text : typeof d?.summary === 'string' ? d.summary : ''))
      .join('');
  }
  return '';
}

interface OpenAIToolCallDelta {
  /** Required by OpenAI; some compatible servers leave it out. */
  index?: number;
  id?: string;
  function?: {
    name?: string;
    arguments?: string;
  };
  /** Gemini 3 (OpenAI-compatible endpoint): `{ google: { thought_signature } }`. */
  extra_content?: Record<string, unknown>;
}

interface PendingToolCall {
  index?: number;
  id: string;
  name: string;
  arguments: string;
  extraContent?: Record<string, unknown>;
}

/**
 * The call this delta belongs to, added to `pending` when it starts a new one.
 *
 * A name marks a first delta. Continuations carry only arguments, so one
 * without an index goes to the latest call. An id alone does not start a call:
 * a nameless call is dropped, and its arguments with it.
 */
function pendingCallFor(pending: PendingToolCall[], tc: OpenAIToolCallDelta): PendingToolCall {
  const starts = !!tc.function?.name;
  let current: PendingToolCall | undefined;
  if (typeof tc.index === 'number') {
    current = pending.filter((p) => p.index === tc.index).at(-1);
    // Servers that number every parallel call 0: a new id with a new name.
    if (current && starts && current.name && tc.id && current.id && tc.id !== current.id) current = undefined;
  } else {
    current = (tc.id && pending.find((p) => p.id === tc.id)) || (starts ? undefined : pending.at(-1));
  }
  if (!current) {
    current = { index: tc.index, id: '', name: '', arguments: '' };
    pending.push(current);
  }
  return current;
}

interface OpenAIChatChunk {
  choices: {
    index: number;
    delta: {
      role?: string;
      content?: string | null;
      tool_calls?: OpenAIToolCallDelta[];
      /** DeepSeek API, vLLM reasoning parsers, llama.cpp server, LM Studio, LiteLLM. */
      reasoning_content?: string | null;
      /** OpenRouter, Groq, newer vLLM. */
      reasoning?: string | null;
      /** OpenRouter's structured form, sent alongside (or instead of) `reasoning`. */
      reasoning_details?: Array<{ type?: string; text?: string | null; summary?: string | null }> | null;
    };
    finish_reason: string | null;
  }[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    /**
     * OpenRouter-style provider-reported exact cost in USD for this
     * request. Opt-in via `usage: { include: true }` in the request
     * body; OpenRouter docs call this the `cost` field. When present,
     * downstream spend tracking uses it verbatim instead of computing
     * from the static MODEL_COSTS table. v0.64 chunk 5.
     */
    cost?: number;
  };
  /** Non-standard: some providers (e.g. OpenRouter) surface errors as an in-stream chunk rather than an HTTP error code. */
  error?: { message?: string };
}

export interface StreamOpenAiSseOptions {
  /** Provider label used in the verbose-mode usage log line. Default: 'openai'. */
  providerLabel?: string;
  /** Prefix used when synthesizing missing tool-call ids. Default: 'openai'. */
  toolCallIdPrefix?: string;
  /**
   * Whether to log actual usage numbers alongside the estimator when
   * verbose mode is on. Default: true. Backends that produce their own
   * usage logs can pass false to suppress the duplicate.
   */
  logUsageInVerbose?: boolean;
  /**
   * When true, throw if the stream ends without a `[DONE]` sentinel.
   * A missing `[DONE]` means the server closed the connection mid-stream —
   * typically a crash or OOM. Default: false, where a stream that ends with
   * neither `[DONE]` nor a `finish_reason` stops with `'error'` instead.
   */
  requireDoneSignal?: boolean;
  /**
   * Custom error message thrown when `requireDoneSignal` is true and
   * the stream ends without `[DONE]`. Defaults to a generic message.
   */
  prematureEofMessage?: string;
}

/**
 * Consume an OpenAI-compatible SSE response body and yield the
 * normalized `StreamEvent` sequence expected by `SideCarClient`.
 *
 * Caller is responsible for: building the request body, dispatching the
 * HTTP call, updating rate-limit stores from response headers, and
 * closing over any per-request state (prompt pruning, retry policy).
 * This helper only reads the body.
 */
export async function* streamOpenAiSse(
  response: Response,
  model: string,
  tools: ToolDefinition[] | undefined,
  signal: AbortSignal | undefined,
  options: StreamOpenAiSseOptions = {},
): AsyncGenerator<StreamEvent> {
  const providerLabel = options.providerLabel ?? 'openai';
  const toolCallIdPrefix = options.toolCallIdPrefix ?? 'openai';
  const logUsageInVerbose = options.logUsageInVerbose ?? true;
  const requireDoneSignal = options.requireDoneSignal ?? false;
  const prematureEofMessage =
    options.prematureEofMessage ??
    `${providerLabel} connection closed before stream completed — the server may have crashed or run out of memory.`;

  if (!response.body) {
    logger.error(`[SideCar] ${providerLabel} API returned an empty response body`);
    throw new Error(`${providerLabel} API returned an empty response body`);
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const thinkState: ThinkTagState = { insideThinkTag: false };
  const textToolState: TextToolCallState = createTextToolCallState(tools);

  // Incremental tool calls, in the order they started.
  let pendingToolCalls: PendingToolCall[] = [];

  /** Flush accumulated tool calls as tool_use events. Used on finish and on [DONE]. */
  function* flushToolCalls(): Generator<StreamEvent> {
    for (const tc of pendingToolCalls) {
      if (tc.name) {
        let parsedArgs: Record<string, unknown> = {};
        let malformedRaw: string | undefined;
        try {
          parsedArgs = JSON.parse(tc.arguments || '{}');
        } catch {
          // Marked, like the Anthropic translator does, so the loop can repair
          // it -- or withhold it when the turn was cut off (#164 ML-15, ML-59).
          // Sent as a bare `{}` it ran as an empty call with no trace of why.
          malformedRaw = tc.arguments;
          logger.warn(`[SideCar] Malformed tool-call arguments for "${tc.name}": ${tc.arguments?.slice(0, 200)}`);
        }
        const toolUse: ToolUseContentBlock = {
          type: 'tool_use',
          id: tc.id || `${toolCallIdPrefix}_tc_${++toolCallIdCounter}`,
          name: tc.name,
          input: parsedArgs,
          ...(malformedRaw !== undefined ? { _malformedInputRaw: malformedRaw } : {}),
          ...(tc.extraContent ? { extraContent: tc.extraContent } : {}),
        };
        yield { type: 'tool_use', toolUse };
      }
    }
    pendingToolCalls = [];
  }

  try {
    let buffer = '';
    let sawDone = false;
    let sawFinish = false;
    let ended = false;
    while (!ended) {
      const { done, value } = await abortableRead(reader, signal);
      ended = done;

      // At the end, a last line with no newline (often `data: [DONE]`) is
      // still in the buffer; terminate it so it is read like the others.
      buffer += done ? decoder.decode() + '\n' : decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() || '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith('data: ')) continue;

        const data = trimmed.slice(6);
        if (data === '[DONE]') {
          sawDone = true;
          yield* flushToolCalls();
          continue;
        }

        let chunk: OpenAIChatChunk;
        try {
          chunk = JSON.parse(data);
        } catch {
          continue;
        }
        // `data:` can carry any valid JSON — `null`, a number, a bare string —
        // none of which is a chat chunk. Skip non-objects so the field accesses
        // below never dereference null/primitive (a `data: null` frame would
        // otherwise crash the whole stream).
        if (!chunk || typeof chunk !== 'object') continue;

        // Usage-only chunk — emitted as the final chunk when the
        // request body included `stream_options: { include_usage: true }`.
        // choices[] is empty on this chunk; don't treat the absence of a
        // choice as a parse skip.
        if (chunk.usage) {
          const u = chunk.usage;
          yield {
            type: 'usage',
            model,
            usage: {
              inputTokens: u.prompt_tokens ?? 0,
              outputTokens: u.completion_tokens ?? 0,
              cacheCreationInputTokens: 0,
              cacheReadInputTokens: 0,
              // Pass through the provider-reported exact cost when present
              // (OpenRouter ships it in `usage.cost`). spendTracker.record
              // prefers this over its price-table computation. v0.64 chunk 5.
              ...(typeof u.cost === 'number' && Number.isFinite(u.cost) ? { costUsd: u.cost } : {}),
            },
          };
          if (logUsageInVerbose && getConfig().verboseMode) {
            logger.info(
              `[SideCar ${providerLabel} ${model}] actual usage: ` +
                `prompt=${(u.prompt_tokens ?? 0).toLocaleString()}t · ` +
                `completion=${(u.completion_tokens ?? 0).toLocaleString()}t · ` +
                `total=${(u.total_tokens ?? 0).toLocaleString()}t`,
            );
          }
        }

        if (chunk.error) {
          throw new Error(`${providerLabel}: ${chunk.error.message ?? 'Server error'}`);
        }

        const choice = chunk.choices?.[0];
        if (!choice) continue;

        const delta = choice.delta;

        // Reasoning in a dedicated field. Many OpenAI-compatible servers
        // separate it from `content` rather than inlining <think> tags; it
        // used to be dropped, which hid the reasoning AND emitted no stream
        // events while a reasoning model thought -- so the loop's first-token
        // / stall timer could abort it mid-thought as a hung request.
        const reasoning = reasoningText(delta);
        if (reasoning) yield { type: 'thinking', thinking: reasoning };

        // Text content: <think> tag parsing plus XML-style text tool-call
        // interception for models that don't emit structured tool_calls.
        if (delta.content) {
          // A text-form call being collected yields nothing until it closes.
          if (textToolState.inBody) yield { type: 'keepalive' };
          for (const ev of parseThinkTags(delta.content, thinkState)) {
            if (ev.type === 'text') {
              yield* parseTextToolCallsStream(ev.text, textToolState);
            } else {
              yield ev;
            }
          }
        }

        if (delta.tool_calls) {
          for (const tc of delta.tool_calls) {
            const existing = pendingCallFor(pendingToolCalls, tc);
            if (tc.id) existing.id = tc.id;
            if (tc.function?.name) existing.name = tc.function.name;
            if (tc.function?.arguments) existing.arguments += tc.function.arguments;
            if (tc.extra_content) existing.extraContent = { ...existing.extraContent, ...tc.extra_content };
          }
          // Nothing is emitted until the arguments are complete.
          yield { type: 'keepalive' };
        }

        if (choice.finish_reason) sawFinish = true;
        if (choice.finish_reason === 'tool_calls' || choice.finish_reason === 'function_call') {
          yield* flushToolCalls();
          yield { type: 'stop', stopReason: 'tool_use' };
        } else if (choice.finish_reason === 'stop') {
          yield { type: 'stop', stopReason: 'end_turn' };
        } else if (choice.finish_reason === 'length') {
          yield { type: 'stop', stopReason: 'max_tokens' };
        }
      }
    }
    // Drain any text still buffered by the streaming tool-call parser.
    yield* flushTextToolCallsStream(textToolState);
    if (requireDoneSignal && !sawDone) {
      throw new Error(prematureEofMessage);
    }
    if (sawFinish) {
      // The model finished; only `[DONE]` is missing.
      yield* flushToolCalls();
    } else if (!sawDone) {
      // Neither end marker: the connection dropped. Pending tool calls are cut
      // off, so they are not run, and the loop is told the turn failed, as the
      // Anthropic and Ollama paths do (#564).
      logger.warn(`[SideCar] ${providerLabel}: stream ended without a finish_reason or [DONE]`);
      yield {
        type: 'warning',
        message: 'The response stream ended before it finished — the response may be truncated.',
      };
      yield { type: 'stop', stopReason: 'error' };
    }
  } finally {
    try {
      await reader.cancel().catch((err: unknown) => {
        if (err instanceof Error && err.name !== 'AbortError') {
          logger.warn('[SideCar][SSE] reader.cancel() error:', err.message);
        }
      });
    } catch {
      reader.releaseLock();
    }
  }
}
