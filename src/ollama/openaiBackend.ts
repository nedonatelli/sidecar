import type { ApiBackend, BackendCapabilities } from './backend.js';
import { repairDanglingToolUses } from './toolPairing.js';
import { logger } from '../system/logger.js';
import type { ChatMessage, ContentBlock, ToolDefinition, StreamEvent } from './types.js';
import { toFunctionTools } from './streamUtils.js';
import { streamOpenAiSse } from './openAiSseStream.js';
import { getConfig } from '../config/settings.js';
import { openAiApiRoot, contextLengthFromModelsList } from '../config/settings/backends.js';
import { RateLimitStore } from './rateLimitState.js';
import { parseOpenAIRateLimitHeaders } from './rateLimitHeaders.js';
import { sidecarFetch } from './sidecarFetch.js';
import {
  EFFORT_REJECTED,
  effectiveThinkingEffort,
  effortRefusedFor,
  recordEffortRefused,
  resolveReasoningEffort,
} from './thinkingEffort.js';
import { prunePrompt, formatPruneStats } from './promptPruner.js';
import { charsToTokens, estimateTokensFromText, estimateRequestTokens } from '../config/tokenEstimation.js';
import { OllamaBackend } from './ollamaBackend.js';
import { AGENT_MAX_OUTPUT_TOKENS } from '../config/constants.js';

/** How long we'll wait on a rate-limit reset before bailing to the caller. */
const MAX_RATE_LIMIT_WAIT_MS = 60_000;

/** listModels failed; `kind` picks the recovery the UI offers (fix the key vs. the connection). */
export class ModelListError extends Error {
  constructor(
    message: string,
    readonly kind: 'auth' | 'connection',
  ) {
    super(message);
    this.name = 'ModelListError';
  }
}

/**
 * Node fetch rejects with an opaque "fetch failed" and keeps the real reason
 * -- an untrusted certificate, a refused connection, an unknown host -- in
 * `err.cause`.
 */
function fetchFailureReason(err: unknown): string {
  const cause = (err as { cause?: { code?: string; message?: string } }).cause;
  if (cause?.message) return cause.code ? `${cause.message} (${cause.code})` : cause.message;
  return err instanceof Error ? err.message : String(err);
}

/**
 * Output cap per request. It was a fixed 4096 for every model -- reasoning
 * included, since `max_completion_tokens` covers an o-series/gpt-5 model's
 * reasoning tokens -- so a reasoning model could spend the whole budget
 * thinking and return nothing, or a tool call cut off mid-JSON. Now it is the
 * `sidecar.maxOutputTokens` setting (default 32768).
 *
 * Trade-off kept in view: OpenAI's rate limiter RESERVES this value against
 * the tokens-per-minute bucket at request time (billing counts only tokens
 * produced), so a large cap uses TPM headroom on low tiers. The setting is the
 * knob for that.
 *
 * On the official API a cap above the model's own output limit is a 400, so
 * it is clamped per model. Other OpenAI-compatible servers (vLLM, llama.cpp,
 * LM Studio, OpenRouter) reject `prompt + max_tokens` past their context
 * instead; that is handled by one retry without the field (see streamChat).
 */
const OPENAI_MODEL_MAX_OUTPUT: ReadonlyArray<[RegExp, number]> = [
  [/^gpt-6/i, 128_000],
  [/^gpt-5/i, 128_000],
  [/^o1-mini/i, 65_536],
  [/^o\d/i, 100_000],
  [/^gpt-4\.1/i, 32_768],
  [/^gpt-4o/i, 16_384],
  [/^gpt-4-turbo|^gpt-4-\d{4}-preview/i, 4_096],
  [/^gpt-4/i, 8_192],
  [/^gpt-3\.5/i, 4_096],
];
/** An official model not in the table: what every current chat model accepts. */
const OPENAI_DEFAULT_MAX_OUTPUT = 16_384;

export function isOfficialOpenAI(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).hostname === 'api.openai.com';
  } catch {
    return false;
  }
}

/** The output cap to send for `model` at `baseUrl`, given the configured setting. */
export function outputCapFor(model: string, baseUrl: string, configured: number): number {
  if (!isOfficialOpenAI(baseUrl)) return configured;
  const modelMax = OPENAI_MODEL_MAX_OUTPUT.find(([re]) => re.test(model))?.[1] ?? OPENAI_DEFAULT_MAX_OUTPUT;
  return Math.min(configured, modelMax);
}

/** A 400 that says the requested output does not fit -- worth one retry without the cap. */
export const OUTPUT_CAP_REJECTED =
  /max_tokens|max_completion_tokens|maximum context|context length|context window|too (large|many tokens)/i;

const TPM_CEILING = /tokens per minute \(TPM\): Limit (\d+), Requested (\d+)/;

/**
 * The error a failed chat request throws. Two provider replies get a plain
 * explanation in front of the raw body: a request larger than the account's
 * whole per-minute token budget (Groq's free tier: 413 at 8K TPM), which no
 * retry or compaction can fix, and a model the provider doesn't serve to this
 * key -- what Groq answers for a model it has shut down.
 */
export function apiFailureMessage(status: number, statusText: string, errorText: string): string {
  const raw = `OpenAI API request failed: ${status} ${statusText}${errorText ? ` — ${errorText}` : ''}`;
  const tpm = TPM_CEILING.exec(errorText);
  if (tpm && Number(tpm[2]) > Number(tpm[1])) {
    return (
      `Request too large for this account's tier: it needs ${Number(tpm[2]).toLocaleString('en-US')} tokens ` +
      `but the tier allows ${Number(tpm[1]).toLocaleString('en-US')} tokens per minute, so retrying won't help. ` +
      `Upgrade the provider tier or switch backends. (${raw})`
    );
  }
  if (errorText.includes('"model_not_found"')) {
    return `The provider doesn't offer this model to this key; it may have been retired. Pick another model in the model picker. (${raw})`;
  }
  return raw;
}

/** The reasoning families: o-series, and gpt-5 onward (gpt-6 included, #229). */
function isReasoningModel(model: string): boolean {
  return /^o\d/i.test(model) || /^gpt-([5-9]|\d{2,})/i.test(model);
}

/**
 * Reasoning models reject `max_tokens`; they require `max_completion_tokens`
 * (`max_tokens` is deprecated on Chat Completions). gpt-6 was sent
 * `max_tokens` because only /^gpt-5/ was matched.
 */
export function maxTokensKey(model: string): 'max_tokens' | 'max_completion_tokens' {
  return isReasoningModel(model) ? 'max_completion_tokens' : 'max_tokens';
}

/**
 * o1/o3/o4/gpt-5 reasoning models reject the `temperature` parameter with a
 * 400. gpt-6 is treated the same: OpenAI's docs don't say it accepts one, and
 * a rejected parameter fails the whole agent turn.
 */
export function supportsTemperature(model: string): boolean {
  return !isReasoningModel(model);
}

/**
 * gpt-6-sol and gpt-6-luna take function calls on Chat Completions only with
 * `reasoning_effort: "none"`; their default is `medium` (OpenAI model pages,
 * checked 2026-10-21). Snapshot ids (`gpt-6-luna-2026-…`) match too.
 */
export function needsReasoningNoneForTools(model: string): boolean {
  return /^gpt-6-(sol|luna)(-|$)/i.test(model);
}

/**
 * Models whose function calling Chat Completions does not support at all:
 * "Chat Completions does not support function calling with GPT-6 Astra or
 * GPT-6.1 Sol" (OpenAI reasoning guide). SideCar only speaks Chat
 * Completions, so an agent turn to them can't work; say so before sending.
 */
export function chatCompletionsCannotCallTools(model: string): boolean {
  return /^gpt-6(\.1-sol|-astra)(-|$)/i.test(model);
}

/**
 * Size a raw string value in approximate tokens. Shared between the
 * estimator above and the verbose-mode breakdown logger so both agree
 * on the char→token ratio.
 */
function approxTokens(s: string): number {
  return estimateTokensFromText(s);
}

/**
 * Log a one-line breakdown of what's inside the outgoing request body
 * — system prompt size, message history size, tool definitions size —
 * when verbose mode is on. Helps diagnose why a chat is burning TPM
 * faster than expected: in practice one of the three buckets is
 * usually dominant and compacting it lands the biggest win.
 */
function logRequestSizeBreakdown(
  model: string,
  systemPrompt: string,
  messages: OpenAIMessage[],
  tools: unknown[] | undefined,
): void {
  if (!getConfig().verboseMode) return;
  const systemTokens = approxTokens(systemPrompt);
  const historyChars = messages.reduce((sum, m) => sum + (typeof m.content === 'string' ? m.content.length : 0), 0);
  const historyTokens = charsToTokens(historyChars);
  const toolsTokens = tools ? approxTokens(JSON.stringify(tools)) : 0;
  const total = systemTokens + historyTokens + toolsTokens;
  logger.info(
    `[SideCar openai ${model}] request breakdown ≈ ` +
      `system=${systemTokens.toLocaleString()}t · ` +
      `history=${historyTokens.toLocaleString()}t · ` +
      `tools=${toolsTokens.toLocaleString()}t · ` +
      `total=${total.toLocaleString()}t`,
  );
}

// ---------------------------------------------------------------------------
// OpenAI-compatible message types
// ---------------------------------------------------------------------------
//
// The SSE response side (OpenAIChatChunk, OpenAIToolCallDelta, the
// ~180-line streaming parser) lives in openAiSseStream.ts so every
// backend that speaks /v1/chat/completions can share it. This file
// only keeps the request-side message shape and the format conversion.

/** A user content part: OpenAI's multi-part form, needed only when the message carries an image. */
export type OpenAIContentPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };

interface OpenAIMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null | OpenAIContentPart[];
  tool_calls?: OpenAIToolCall[];
  tool_call_id?: string;
}

interface OpenAIToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
  extra_content?: Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// Message format conversion
// ---------------------------------------------------------------------------

export function toOpenAIMessages(input: ChatMessage[], systemPrompt: string): OpenAIMessage[] {
  const result: OpenAIMessage[] = [];
  // The API refuses a tool message with no call before it, and a call with no
  // tool message answering it; pair them first (#642).
  const messages = repairDanglingToolUses(input);

  if (systemPrompt) {
    result.push({ role: 'system', content: systemPrompt });
  }

  for (const msg of messages) {
    if (typeof msg.content === 'string') {
      result.push({ role: msg.role, content: msg.content });
      continue;
    }

    const blocks = msg.content as ContentBlock[];

    if (msg.role === 'user') {
      const toolResults = blocks.filter((b) => b.type === 'tool_result');
      const textBlocks = blocks.filter((b) => b.type === 'text');
      const hasImage = blocks.some((b) => b.type === 'image');

      // Emit tool result messages
      for (const tr of toolResults) {
        if (tr.type === 'tool_result') {
          result.push({ role: 'tool', content: tr.content, tool_call_id: tr.tool_use_id });
        }
      }

      if (hasImage) {
        // Images were dropped here, so a pasted screenshot never reached the
        // model and visual_verify could pass a screenshot it never saw (#421).
        // They go as data-URL `image_url` parts, in block order with the text.
        const parts: OpenAIContentPart[] = [];
        for (const b of blocks) {
          if (b.type === 'text') parts.push({ type: 'text', text: b.text });
          else if (b.type === 'image') {
            parts.push({
              type: 'image_url',
              image_url: { url: `data:${b.source.media_type};base64,${b.source.data}` },
            });
          }
        }
        result.push({ role: 'user', content: parts });
      } else if (textBlocks.length > 0) {
        // Text only: a plain string, the form every OpenAI-compatible server takes.
        const text = textBlocks.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
        result.push({ role: 'user', content: text });
      }
    } else {
      // A turn whose only block is the reasoning SideCar keeps in history, or
      // whose reasoning has since been pruned (#685): the chat completions
      // format has no field for it here, so the turn is left out.
      if (blocks.every((b) => b.type === 'thinking')) continue;

      // Assistant messages may contain text + tool_use blocks
      const textParts: string[] = [];
      const toolCalls: OpenAIToolCall[] = [];

      for (const block of blocks) {
        if (block.type === 'text') {
          textParts.push(block.text);
        } else if (block.type === 'tool_use') {
          toolCalls.push({
            id: block.id,
            type: 'function',
            function: {
              name: block.name,
              arguments: JSON.stringify(block.input),
            },
            // Returned exactly as the model sent it (Gemini 3's thought_signature).
            ...(block.extraContent ? { extra_content: block.extraContent } : {}),
          });
        }
      }

      // `null` content is allowed only beside tool_calls; a turn with neither
      // text nor calls (thinking only) goes as an empty string (#642).
      const assistantMsg: OpenAIMessage = {
        role: 'assistant',
        content: textParts.join('\n') || (toolCalls.length > 0 ? null : ''),
      };
      if (toolCalls.length > 0) {
        assistantMsg.tool_calls = toolCalls;
      }
      result.push(assistantMsg);
    }
  }

  return result;
}

// ---------------------------------------------------------------------------
// OpenAI-compatible backend
// ---------------------------------------------------------------------------

/**
 * Backend for any OpenAI-compatible API server.
 * Works with LM Studio, vLLM, llama.cpp, text-generation-webui,
 * OpenRouter, and any server exposing /v1/chat/completions.
 */
export class OpenAIBackend implements ApiBackend {
  constructor(
    protected baseUrl: string,
    protected apiKey: string,
    protected rateLimits: RateLimitStore = new RateLimitStore(),
  ) {}

  /** Expose the rate-limit snapshot for status UIs and tests. */
  getRateLimits(): RateLimitStore {
    return this.rateLimits;
  }

  protected get chatUrl(): string {
    return `${openAiApiRoot(this.baseUrl)}/chat/completions`;
  }

  protected get modelsUrl(): string {
    // Same root as chatUrl: a base URL that already ends in /v1 (the Groq,
    // Fireworks and OpenRouter profiles, a vLLM or LM Studio URL) became
    // /v1/v1/models, which 404s -- and an empty model list made the backend
    // switch clear the model.
    return `${openAiApiRoot(this.baseUrl)}/models`;
  }

  /**
   * Header hook for subclasses that need to attach provider-specific
   * metadata (e.g. OpenRouter's HTTP-Referer and X-Title identifiers
   * used for their public leaderboard). Returns nothing by default.
   */
  protected extraHeaders(): Record<string, string> {
    return {};
  }

  /**
   * Hook for subclasses to contribute additional top-level request-body
   * fields. Default empty. OpenRouter uses this to include
   * `usage: { include: true }` so the streaming response ships
   * `usage.cost` on the final chunk.
   */
  protected extraBodyFields(): Record<string, unknown> {
    return {};
  }

  protected getHeaders(): Record<string, string> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json', ...this.extraHeaders() };
    if (this.apiKey && this.apiKey !== 'ollama') {
      headers['Authorization'] = `Bearer ${this.apiKey}`;
    }
    return headers;
  }

  async *streamChat(
    model: string,
    systemPrompt: string,
    messages: ChatMessage[],
    signal?: AbortSignal,
    tools?: ToolDefinition[],
  ): AsyncGenerator<StreamEvent> {
    const cfg = getConfig();
    const dedupExemptTools = tools
      ? new Set(tools.filter((t) => t.nondeterministicOutput).map((t) => t.name))
      : undefined;
    const pruned = prunePrompt(systemPrompt, messages, {
      enabled: cfg.promptPruningEnabled,
      maxToolResultTokens: cfg.promptPruningMaxToolResultTokens,
      dedupExemptTools,
    });
    // observability (see Anthropic backend for rationale).
    const _pruneLog = formatPruneStats(pruned.stats);
    if (_pruneLog) logger.info(`[SideCar] ${_pruneLog}`);
    const openaiMessages = toOpenAIMessages(pruned.messages, pruned.systemPrompt);
    const functionTools = tools && tools.length > 0 ? toFunctionTools(tools) : undefined;

    if (functionTools && isOfficialOpenAI(this.baseUrl) && chatCompletionsCannotCallTools(model)) {
      throw new Error(
        `${model} can't call tools through OpenAI's Chat Completions API, which SideCar uses, so agent requests ` +
          `to it fail. Pick gpt-6-sol or gpt-6-luna in the model picker.`,
      );
    }

    const outputCap = outputCapFor(model, this.baseUrl, cfg.maxOutputTokens ?? AGENT_MAX_OUTPUT_TOKENS);
    const body: Record<string, unknown> = {
      model,
      messages: openaiMessages,
      stream: true,
      // See OPENAI_MODEL_MAX_OUTPUT above: the setting, clamped per model on
      // the official API. Sent explicitly so the TPM reservation is ours to
      // choose rather than the model's full default.
      [maxTokensKey(model)]: outputCap,
      // Ask OpenAI to include `usage` on the final stream chunk so we
      // can emit a StreamUsageEvent and feed spendTracker with real
      // numbers instead of heuristic estimates.
      stream_options: { include_usage: true },
      ...(tools && tools.length > 0 && supportsTemperature(model) ? { temperature: cfg.agentTemperature } : {}),
      ...this.extraBodyFields(),
    };
    // Without `none`, gpt-6-sol/luna reject the tools (see
    // needsReasoningNoneForTools), so that wins over the thinking level.
    // Otherwise the level (#655), unless this server refused it before.
    const reasoningEffort =
      functionTools && needsReasoningNoneForTools(model)
        ? 'none'
        : effortRefusedFor(this.baseUrl, model)
          ? undefined
          : resolveReasoningEffort(effectiveThinkingEffort({ thinkingEffort: cfg.thinkingEffort }), model);
    if (reasoningEffort !== undefined) body.reasoning_effort = reasoningEffort;

    if (functionTools) {
      body.tools = functionTools;
    }

    logRequestSizeBreakdown(model, pruned.systemPrompt, openaiMessages, functionTools);

    const send = () =>
      sidecarFetch(
        this.chatUrl,
        {
          method: 'POST',
          headers: this.getHeaders(),
          body: JSON.stringify(body),
          signal,
        },
        {
          rateLimits: this.rateLimits,
          estimatedTokens: estimateRequestTokens(pruned.systemPrompt, pruned.messages, outputCap),
          maxRateLimitWaitMs: MAX_RATE_LIMIT_WAIT_MS,
          parseRateLimitHeaders: parseOpenAIRateLimitHeaders,
          label: 'openai',
        },
      );

    let response = await send();
    if (!response.ok) {
      let errorText = await response.text().catch(() => '');
      // A non-OpenAI server rejecting prompt + cap past its context: retry
      // once without the cap, so the server uses the room it actually has.
      if (response.status === 400 && !isOfficialOpenAI(this.baseUrl) && OUTPUT_CAP_REJECTED.test(errorText)) {
        logger.info(`[SideCar] ${model}: server rejected max output ${outputCap}; retrying without a cap`);
        delete body[maxTokensKey(model)];
        response = await send();
        if (!response.ok) errorText = await response.text().catch(() => '');
      }
      // A server or model that takes no reasoning_effort (#655): once more
      // without it, and none to this model from now on. The forced `none`
      // for gpt-6-sol/luna is not dropped: without it the tools fail.
      if (
        !response.ok &&
        response.status === 400 &&
        body.reasoning_effort !== undefined &&
        !(functionTools && needsReasoningNoneForTools(model)) &&
        EFFORT_REJECTED.test(errorText)
      ) {
        recordEffortRefused(this.baseUrl, model, 'reasoning_effort');
        delete body.reasoning_effort;
        response = await send();
        if (!response.ok) errorText = await response.text().catch(() => '');
      }
      if (!response.ok) {
        throw new Error(apiFailureMessage(response.status, response.statusText, errorText));
      }
    }

    yield* streamOpenAiSse(response, model, tools, signal, {
      providerLabel: 'openai',
      toolCallIdPrefix: 'openai',
    });
  }

  async complete(
    model: string,
    systemPrompt: string,
    messages: ChatMessage[],
    maxTokens: number,
    signal?: AbortSignal,
  ): Promise<string> {
    // A reasoning model's `max_completion_tokens` covers its reasoning too, so
    // the 256-512 a caller asks for could all go on thinking, leaving no answer
    // (#421). Such a model gets at least the streamChat cap; it still stops
    // when its answer is done.
    const cap = isReasoningModel(model)
      ? outputCapFor(model, this.baseUrl, Math.max(maxTokens, getConfig().maxOutputTokens ?? AGENT_MAX_OUTPUT_TOKENS))
      : maxTokens;
    const body = {
      model,
      messages: toOpenAIMessages(messages, systemPrompt),
      [maxTokensKey(model)]: cap,
      stream: false,
    };

    const response = await sidecarFetch(
      this.chatUrl,
      {
        method: 'POST',
        headers: this.getHeaders(),
        body: JSON.stringify(body),
        signal,
      },
      {
        rateLimits: this.rateLimits,
        estimatedTokens: estimateRequestTokens(systemPrompt, messages, cap),
        maxRateLimitWaitMs: MAX_RATE_LIMIT_WAIT_MS,
        parseRateLimitHeaders: parseOpenAIRateLimitHeaders,
        label: 'openai',
      },
    );

    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      throw new Error(apiFailureMessage(response.status, response.statusText, errorText));
    }

    const data = (await response.json()) as {
      choices: { message: { content: string | null }; finish_reason?: string | null }[];
    };
    const choice = data.choices?.[0];
    const content = choice?.message?.content || '';
    // Empty and cut off: the cap ran out before any answer. Returned as '',
    // that read as a real (empty) answer to every caller.
    if (!content && choice?.finish_reason === 'length') {
      throw new Error(
        `${model} reached its output limit (${cap} tokens) before writing an answer.` +
          (isReasoningModel(model) ? ' Its reasoning counts against that limit; raise sidecar.maxOutputTokens.' : ''),
      );
    }
    return content;
  }

  /** Answers from `/models`, per models URL and model; see contextWindowFromModels. */
  private static contextWindows = new Map<string, number | null>();

  /** Test seam: forget cached `/models` answers. */
  static __resetContextWindowsForTests(): void {
    OpenAIBackend.contextWindows.clear();
  }

  /**
   * The context window this server reports for `model` on its own `/models`
   * endpoint (`context_length` / `context_window`), or null. vLLM reports its
   * --max-model-len, and OpenRouter, Groq and Fireworks report each model's
   * window; without it the budget fell back to a 128K default, and a 32K model
   * answered "maximum context length" errors instead of compressing (#558).
   *
   * Cached per models URL and model: it was an uncached request of up to 10 s
   * before every run. A failed request is not cached, so a server that was
   * down is asked again next time.
   */
  async contextWindowFromModels(model: string, signal?: AbortSignal): Promise<number | null> {
    const key = `${this.modelsUrl}\n${model}`;
    if (OpenAIBackend.contextWindows.has(key)) return OpenAIBackend.contextWindows.get(key) ?? null;
    try {
      // Bounded: this runs before the agent loop's first iteration, so it
      // must never be able to hang the run.
      const timeout = AbortSignal.timeout(10_000);
      const response = await fetch(this.modelsUrl, {
        headers: this.getHeaders(),
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      if (!response.ok) return null;
      const reported = contextLengthFromModelsList(await response.json(), model);
      OpenAIBackend.contextWindows.set(key, reported);
      return reported;
    } catch {
      return null;
    }
  }

  /**
   * List available models from the /v1/models endpoint. Throws ModelListError
   * when the server can't be reached or refuses the request: an empty list
   * here left the model picker blank with no hint that the key was wrong or
   * the certificate untrusted.
   */
  async listModels(): Promise<{ id: string; owned_by?: string }[]> {
    const url = this.modelsUrl;
    let response: Response;
    try {
      response = await fetch(url, { headers: this.getHeaders() });
    } catch (err) {
      throw new ModelListError(`Could not connect to ${url}: ${fetchFailureReason(err)}.`, 'connection');
    }
    if (!response.ok) {
      const status = `${response.status} ${response.statusText}`.trim();
      if (response.status === 401 || response.status === 403) {
        throw new ModelListError(`${url} answered ${status}. Check the API key.`, 'auth');
      }
      throw new ModelListError(`${url} answered ${status}.`, 'connection');
    }
    const data = (await response.json()) as { data: { id: string; owned_by?: string }[] };
    return data.data || [];
  }

  // --- Native capabilities ---
  //
  // OpenAI-compat hosts that are actually Ollama underneath get a
  // fallback to `/api/chat` when the OAI-compat `/v1/chat/completions`
  // path glitches. Probe `/api/tags` lazily on first failure — OpenAI,
  // LM Studio, together.ai, and the cloud OpenAI-compat hosts all
  // return 404 there, so the capability effectively auto-disables.
  //
  // Probe result caches on the instance so we don't round-trip every
  // failure. `null` = not yet probed; `true` = confirmed Ollama;
  // `false` = confirmed non-Ollama (never retry).
  private _ollamaProbeResult: boolean | null = null;
  /** In-flight probe so concurrent `matches` calls share one request. */
  private _ollamaProbePromise: Promise<boolean> | null = null;

  private async probeIsOllama(): Promise<boolean> {
    if (this._ollamaProbeResult !== null) return this._ollamaProbeResult;
    if (this._ollamaProbePromise) return this._ollamaProbePromise;

    this._ollamaProbePromise = (async () => {
      try {
        const response = await fetch(`${this.baseUrl}/api/tags`, {
          method: 'GET',
          headers: this.getHeaders(),
          signal: AbortSignal.timeout(2000),
        });
        if (!response.ok) return false;
        // Loose schema check — Ollama's /api/tags returns `{ models: [...] }`.
        // A response that parses as JSON but doesn't match is probably
        // some other server that happens to serve 200 on a generic GET.
        const data = (await response.json().catch(() => null)) as { models?: unknown } | null;
        return Array.isArray(data?.models);
      } catch {
        return false;
      }
    })();

    const result = await this._ollamaProbePromise;
    this._ollamaProbeResult = result;
    this._ollamaProbePromise = null;
    return result;
  }

  /** Lazy Ollama backend used for the fallback. Shares baseUrl. */
  private _ollamaFallback: OllamaBackend | null = null;
  private getOllamaFallback(): OllamaBackend {
    if (!this._ollamaFallback) {
      this._ollamaFallback = new OllamaBackend(this.baseUrl);
    }
    return this._ollamaFallback;
  }

  nativeCapabilities(): BackendCapabilities {
    return {
      oaiCompatFallback: {
        matches: (err: unknown): boolean => {
          // Only retry on signals plausibly caused by the OAI-compat
          // layer glitching (upstream 5xx, proxy errors, malformed
          // responses). Auth errors, abort signals, and 4xx (other
          // than 502+) must NOT trigger a retry — those are real
          // failures the circuit breaker needs to see.
          const message = err instanceof Error ? err.message : String(err);
          if (err instanceof Error && err.name === 'AbortError') return false;
          // Match the error-shape our existing OpenAIBackend throws:
          // `OpenAI API request failed: 502 Bad Gateway — …`
          const looksLikeOaiGlitch =
            /\b(502|503|504)\b/.test(message) ||
            /malformed (json|response)/i.test(message) ||
            /empty response body/i.test(message);
          if (!looksLikeOaiGlitch) return false;
          // Final gate: is the host actually Ollama? This is the
          // lazy probe — if it says no, never retry (and never
          // advertise a retry for any future failure either,
          // thanks to the cache).
          // Unfortunately matches() is sync; we can't await the
          // probe here. Kick it off in the background and let the
          // next failure's retry attempt use the cached result.
          // First-failure case: return true optimistically; the
          // actual fallback call will short-circuit if the probe
          // then resolves to false.
          if (this._ollamaProbeResult === false) return false;
          // Fire-and-forget probe to populate the cache for the next
          // failure. Optimistically advertise the fallback on this
          // call — `fallbackStreamChat` awaits the probe and declines
          // if the host isn't actually Ollama.
          void this.probeIsOllama();
          return true;
        },
        fallbackStreamChat: async function* (
          this: OpenAIBackend,
          model: string,
          systemPrompt: string,
          messages: ChatMessage[],
          signal?: AbortSignal,
          tools?: ToolDefinition[],
        ): AsyncGenerator<StreamEvent> {
          // Confirm (or wait on) the probe before actually doing the
          // fallback — avoids a pointless second request against a
          // non-Ollama host.
          const isOllama = await this.probeIsOllama();
          if (!isOllama) {
            throw new Error(`Native Ollama fallback declined: ${this.baseUrl} does not respond like an Ollama host.`);
          }
          yield* this.getOllamaFallback().streamChat(model, systemPrompt, messages, signal, tools);
        }.bind(this),
        fallbackComplete: async (
          model: string,
          systemPrompt: string,
          messages: ChatMessage[],
          maxTokens: number,
          signal?: AbortSignal,
        ): Promise<string> => {
          const isOllama = await this.probeIsOllama();
          if (!isOllama) {
            throw new Error(`Native Ollama fallback declined: ${this.baseUrl} does not respond like an Ollama host.`);
          }
          return this.getOllamaFallback().complete(model, systemPrompt, messages, maxTokens, signal);
        },
      },
    };
  }
}
