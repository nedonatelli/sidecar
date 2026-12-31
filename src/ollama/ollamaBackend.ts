import type { ApiBackend, ResponseFormat } from './backend.js';
import { logger } from '../system/logger.js';
import { OllamaRawCapture } from './ollamaRawCapture.js';
import {
  effectiveThinkingEffort,
  readOllamaThinkingValues,
  resolveOllamaThink,
  type ThinkingEffort,
} from './thinkingEffort.js';
import type { ChatMessage, ContentBlock, ToolDefinition, ToolUseContentBlock, StreamEvent } from './types.js';
import { sidecarFetch } from './sidecarFetch.js';
import { prunePrompt, formatPruneStats } from './promptPruner.js';
import { repairDanglingToolUses } from './toolPairing.js';
import {
  abortableRead,
  toFunctionTools,
  parseThinkTags,
  parseTextToolCallsStream,
  flushTextToolCallsStream,
  createTextToolCallState,
  type ThinkTagState,
  type TextToolCallState,
} from './streamUtils.js';
import { getConfig, ollamaApiRoot } from '../config/settings.js';
import {
  TOOL_FAILURE_THRESHOLD,
  MODEL_PROBE_BATCH_SIZE,
  contextCapForModel,
  AGENT_MAX_OUTPUT_TOKENS,
  fitOutputBudget,
} from '../config/constants.js';
import { estimateRequestTokens } from '../config/tokenEstimation.js';

/**
 * Ollama's `done_reason` in the loop's vocabulary. `length` means the turn hit
 * num_predict (or the context): report it as `max_tokens` so the loop can tell
 * a cut-off turn from a finished one.
 */
export function normalizeDoneReason(reason: string): string {
  return reason === 'length' ? 'max_tokens' : reason;
}

/**
 * The stop event for a finished Ollama stream. A turn that carried a tool call
 * reports `tool_use` -- EXCEPT when it hit the limit: `length` wins, so the
 * loop can withhold a call that was cut off mid-arguments instead of repairing
 * it into a shorter complete one (#164 ML-15). A call that arrived whole still
 * runs; the loop judges each call by its own arguments.
 */
export function ollamaStopReason(doneReason: string | undefined, sawToolCall: boolean): string {
  if (doneReason === 'length') return 'max_tokens';
  if (sawToolCall) return 'tool_use';
  if (doneReason === 'stop' || !doneReason) return 'end_turn';
  return normalizeDoneReason(doneReason);
}

// ---------------------------------------------------------------------------
// Tool support detection
// ---------------------------------------------------------------------------

/**
 * The Ollama host the most recent request or probe went to. The model-only
 * readers below (`modelSupportsTools`, `getCachedOllamaNumCtx`) answer for it.
 */
let lastHost: string | null = null;

/**
 * Cache key for one model on one host. Keyed by model name alone, switching
 * between a local and a remote Ollama reused the other host's window and tool
 * support (#421).
 */
function hostModelKey(baseUrl: string, model: string): string {
  const host = ollamaApiRoot(baseUrl);
  lastHost = host;
  return `${host}\n${model}`;
}

/** The key a model-only reader uses: the model on the last host talked to. */
function lastHostKey(model: string): string {
  return `${lastHost ?? ''}\n${model}`;
}

/**
 * Cache of model tool support queried from Ollama's /api/show endpoint, per
 * host and model (hostModelKey). true = supports tools, false = does not.
 * Models not in the cache haven't been probed yet — we optimistically
 * assume tool support until proven otherwise (by probing or runtime failure).
 */
const toolCapabilityCache = new Map<string, boolean>();

/**
 * Cache of resolved context lengths (tokens) per host and model, populated by
 * probeModelToolSupport which already calls /api/show. Prefers the runtime
 * `num_ctx` from model parameters (set via Modelfile) so a user who customised
 * their model gets the right value; falls back to the native context length
 * baked into the GGUF. null = /api/show didn't report a value.
 */
const numCtxCache = new Map<string, number | null>();
/**
 * The `think` values each model accepts, per host and model, from the same
 * `/api/show` payloads that fill numCtxCache (#655). null = the payload had no
 * `thinking.values` (an older Ollama, or a model that can't think).
 */
const thinkingValuesCache = new Map<string, (string | boolean)[] | null>();
/**
 * Whether each model accepts images, per host and model, from the same
 * `/api/show` payloads: true when `capabilities` lists `vision` (#669). null =
 * the payload had no `capabilities` (an older Ollama), so callers fall back to
 * guessing from the model's name.
 */
const visionCapabilityCache = new Map<string, boolean | null>();

/** Vision support from an `/api/show` payload, or null when it reports no capabilities. */
function readVision(data: { capabilities?: unknown }): boolean | null {
  return Array.isArray(data.capabilities) ? data.capabilities.includes('vision') : null;
}
/**
 * Pull a context window out of an `/api/show` payload. Prefers the runtime
 * `num_ctx` (which reflects Modelfile overrides) over the native GGUF
 * `context_length` for stock pulls. Null when neither is present.
 */
function readNumCtx(data: { parameters?: string; model_info?: Record<string, unknown> }): number | null {
  const match = data.parameters?.match(/^num_ctx\s+(\d+)/m);
  if (match) return parseInt(match[1], 10);
  for (const [key, value] of Object.entries(data.model_info ?? {})) {
    if (key.toLowerCase().includes('context_length') && typeof value === 'number') return value;
  }
  return null;
}

/**
 * GPU layer count from `SIDECAR_OLLAMA_NUM_GPU`, for headless benchmarks only;
 * there is no setting, and normal use lets Ollama fit the model. On Windows,
 * Ollama 0.40's fit leaves too little VRAM for CUDA's own overhead, so when other
 * apps hold GPU memory, gemma4:31b's buffers spill to system RAM and prompt eval
 * drops ~10x (measured 2026-10-19: 160 vs 1,800 tok/s at 58 vs 57 layers), and
 * OLLAMA_GPU_OVERHEAD doesn't reach the llama.cpp runner's fit. Every request
 * must send it: Ollama reloads the model when options differ. Null when unset.
 */
export function envNumGpu(): number | null {
  const raw = process.env.SIDECAR_OLLAMA_NUM_GPU;
  if (raw === undefined || raw === '') return null;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

/**
 * The explicit context window, in precedence order: the `sidecar.ollama.numCtx`
 * setting, then `SIDECAR_OLLAMA_NUM_CTX`. The env fallback exists because the
 * setting is VS Code-only, which left benchmarks with no way to pin the window
 * at all (mirrors SIDECAR_AGENT_SEED). Null when neither is set. The request
 * sends it and the context budget sizes to it, so both read it from here.
 */
export function ollamaNumCtxOverride(ollamaNumCtx: number | null | undefined): number | null {
  const envNumCtx = process.env.SIDECAR_OLLAMA_NUM_CTX;
  const override = ollamaNumCtx ?? (envNumCtx !== undefined && envNumCtx !== '' ? Number(envNumCtx) : null);
  return override !== null && Number.isFinite(override) ? override : null;
}

/** In-flight `/api/show` probes, so concurrent requests don't stampede one model. */
const numCtxProbes = new Map<string, Promise<void>>();

/**
 * When a model's `/api/show` last FAILED (non-2xx, timeout, unreachable). A
 * failure used to be cached as `null` for the session, which pinned the budget
 * at the 32 K floor after one slow probe (#421); it is now retried once
 * NUM_CTX_PROBE_RETRY_MS has passed. A probe that succeeded but reported no
 * window is still cached as `null` for good.
 */
const numCtxProbeFailedAt = new Map<string, number>();
const NUM_CTX_PROBE_RETRY_MS = 60_000;

/**
 * Guarantee `numCtxCache` holds an entry for `model`, probing once if it does not.
 *
 * `numCtxCache` used to be filled ONLY as a side effect of
 * `probeModelToolSupport`, and every caller of that lives in `src/webview/`.
 * So the extension got a model's real window while every headless caller —
 * benchmarks, the eval harness, the SWE runner — silently fell through to
 * `Math.max(0, 32_768)`, turning the floor into the ceiling. Confirmed live:
 * `ollama ps` reported CONTEXT 32768 for gemma4:e4b under the eval harness,
 * against its 131 072 native window. Every SWE number was measured at a quarter
 * of the context real users get.
 *
 * Probing here rather than at each call site is what keeps the two paths from
 * drifting again: the window is now a property of talking to Ollama, not of
 * having come through the UI first.
 *
 * An uninformative probe caches `null` so a model that cannot report its
 * window is not re-probed on every single request; a failed one is retried
 * after NUM_CTX_PROBE_RETRY_MS (see numCtxProbeFailedAt).
 */
async function ensureNumCtxProbed(baseUrl: string, model: string): Promise<void> {
  const key = hostModelKey(baseUrl, model);
  if (numCtxCache.has(key)) return;
  const failedAt = numCtxProbeFailedAt.get(key);
  if (failedAt !== undefined && Date.now() - failedAt < NUM_CTX_PROBE_RETRY_MS) return;
  let inflight = numCtxProbes.get(key);
  if (!inflight) {
    inflight = (async () => {
      // Deliberately NOT routed through probeModelToolSupport: that function
      // short-circuits on `toolCapabilityCache`, so a model whose tool support
      // was probed at a moment when /api/show carried no context_length would
      // return early and leave the window unknown forever. The two caches are
      // now independent, each filled by whoever needs it first.
      try {
        const response = await fetch(`${baseUrl}/api/show`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ model }),
          signal: AbortSignal.timeout(3000),
        });
        if (!response.ok) {
          numCtxProbeFailedAt.set(key, Date.now());
          return;
        }
        const data = (await response.json()) as {
          capabilities?: string[];
          parameters?: string;
          model_info?: Record<string, unknown>;
        };
        numCtxCache.set(key, readNumCtx(data));
        thinkingValuesCache.set(key, readOllamaThinkingValues(data));
        visionCapabilityCache.set(key, readVision(data));
        numCtxProbeFailedAt.delete(key);
      } catch {
        // Unreachable Ollama, timeout, malformed payload: fall back to the
        // 32 K floor for now, and probe again after the retry interval.
        numCtxProbeFailedAt.set(key, Date.now());
      }
    })().finally(() => {
      numCtxProbes.delete(key);
    });
    numCtxProbes.set(key, inflight);
  }
  await inflight;
}

/** Test seam: drop probe state so a case can exercise the cold path. */
export function __resetNumCtxProbesForTests(): void {
  numCtxCache.clear();
  thinkingValuesCache.clear();
  visionCapabilityCache.clear();
  numCtxProbes.clear();
  numCtxProbeFailedAt.clear();
}

/**
 * The `think` values a model accepts (#655), from the `/api/show` probe that
 * also finds the context window (probed here if it hasn't run). Null when
 * Ollama doesn't report them or can't be reached.
 */
export async function getOllamaThinkingValues(baseUrl: string, model: string): Promise<(string | boolean)[] | null> {
  const root = ollamaApiRoot(baseUrl);
  const key = hostModelKey(root, model);
  if (!thinkingValuesCache.has(key)) await ensureNumCtxProbed(root, model);
  return thinkingValuesCache.get(key) ?? null;
}

/**
 * Whether Ollama reports that a model accepts images (#669), from the same
 * `/api/show` probe (run here if it hasn't been). Null when Ollama reports no
 * capabilities or can't be reached.
 */
export async function getOllamaVisionSupport(baseUrl: string, model: string): Promise<boolean | null> {
  const root = ollamaApiRoot(baseUrl);
  const key = hostModelKey(root, model);
  if (!visionCapabilityCache.has(key)) await ensureNumCtxProbed(root, model);
  return visionCapabilityCache.get(key) ?? null;
}

/**
 * The cached vision answer for a model, with no request: true or false once an
 * `/api/show` probe has run (the model list probes every installed model), and
 * null before that or when Ollama reported no capabilities. For the tool
 * catalog, which is built synchronously.
 */
export function cachedOllamaVisionSupport(baseUrl: string, model: string): boolean | null {
  for (const host of [ollamaApiRoot(baseUrl), baseUrl]) {
    const v = visionCapabilityCache.get(hostModelKey(host, model));
    if (v !== undefined && v !== null) return v;
  }
  return null;
}

/** Return the cached context length for a model on the last host used, or null if not yet probed. */
export function getCachedOllamaNumCtx(model: string): number | null {
  return numCtxCache.get(lastHostKey(model)) ?? null;
}

/**
 * Runtime tool support tracking. If a model is sent tools but never
 * returns tool calls after several attempts, we stop sending tools
 * to avoid wasting context on tool definitions.
 */
const toolSupportFailures = new Map<string, number>();

/**
 * Synchronous check used in the hot path (streamChat).
 * Returns false if the model is known not to support tools (via probe or runtime failure).
 * Returns true if the model is known to support tools OR hasn't been probed yet (optimistic).
 */
function supportsTools(key: string, model: string): boolean {
  // Check the probed capability cache first. Both answers are explicit signals
  // (Ollama's /api/show capabilities, or its 400 "does not support tools"),
  // and both win over the runtime heuristic below.
  const cached = toolCapabilityCache.get(key);
  if (cached === false) return false;
  // #314: the failure count is an inference from text that LOOKED like a tool
  // call (loop.ts). It used to override a probed `tools` capability, and a
  // native-tool model that showed a JSON example three times lost its tools
  // with no way back: it was no longer sent any to call. It now applies only to
  // models whose capability is unknown.
  if (cached === true) return true;

  // Capability unknown (not probed, or the probe failed): use the runtime count.
  const failures = toolSupportFailures.get(model) || 0;
  return failures < TOOL_FAILURE_THRESHOLD;
}

/**
 * Query Ollama's /api/show endpoint for a model's capabilities.
 * Caches the result so subsequent checks are synchronous.
 * Returns true if the model reports tool support, false otherwise.
 * On network/parse errors, returns true (optimistic — let runtime detection handle it).
 */
export async function probeModelToolSupport(baseUrl: string, model: string): Promise<boolean> {
  const key = hostModelKey(baseUrl, model);
  // Return cached result if available
  const cached = toolCapabilityCache.get(key);
  if (cached !== undefined) return cached;

  try {
    const response = await fetch(`${baseUrl}/api/show`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model }),
      signal: AbortSignal.timeout(3000),
    });

    if (!response.ok) {
      // Model might not be installed yet — don't cache, stay optimistic
      return true;
    }

    const data = (await response.json()) as {
      capabilities?: string[];
      parameters?: string;
      model_info?: Record<string, unknown>;
    };
    const hasTools = Array.isArray(data.capabilities) && data.capabilities.includes('tools');
    toolCapabilityCache.set(key, hasTools);

    // Extract context length while we have the /api/show response.
    // Prefer the runtime num_ctx (reflects Modelfile overrides); fall back to
    // the native GGUF context_length for stock pulls.
    numCtxCache.set(key, readNumCtx(data));
    thinkingValuesCache.set(key, readOllamaThinkingValues(data));
    visionCapabilityCache.set(key, readVision(data));

    return hasTools;
  } catch {
    // Network error or timeout — stay optimistic
    return true;
  }
}

/**
 * Delete a model from Ollama via DELETE /api/delete.
 * Throws if Ollama returns a non-2xx response.
 */
export async function deleteOllamaModel(baseUrl: string, model: string): Promise<void> {
  const response = await fetch(`${baseUrl}/api/delete`, {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model }),
    signal: AbortSignal.timeout(10_000),
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => '');
    throw new Error(`Failed to delete model "${model}": ${response.status}${errorText ? ` — ${errorText}` : ''}`);
  }

  // Evict capability caches for the deleted model
  const key = hostModelKey(baseUrl, model);
  toolCapabilityCache.delete(key);
  numCtxCache.delete(key);
  thinkingValuesCache.delete(key);
  visionCapabilityCache.delete(key);
  numCtxProbes.delete(key);
  numCtxProbeFailedAt.delete(key);
  toolSupportFailures.delete(model);
}

/**
 * Probe tool support for multiple models in parallel.
 * Called during model list loading to pre-populate the cache.
 */
export async function probeAllModelToolSupport(baseUrl: string, modelNames: string[]): Promise<Map<string, boolean>> {
  const results = new Map<string, boolean>();
  const uncached = modelNames.filter((m) => !toolCapabilityCache.has(hostModelKey(baseUrl, m)));

  // Probe uncached models in parallel (limit concurrency to avoid hammering Ollama)
  const BATCH_SIZE = MODEL_PROBE_BATCH_SIZE;
  for (let i = 0; i < uncached.length; i += BATCH_SIZE) {
    const batch = uncached.slice(i, i + BATCH_SIZE);
    await Promise.all(batch.map((m) => probeModelToolSupport(baseUrl, m)));
  }

  for (const name of modelNames) {
    results.set(name, toolCapabilityCache.get(hostModelKey(baseUrl, name)) ?? true);
  }
  return results;
}

/** Record that a model was sent tools but did not use them. */
export function recordToolFailure(model: string): void {
  const count = (toolSupportFailures.get(model) || 0) + 1;
  toolSupportFailures.set(model, count);
  // Only true when the capability is unknown: a probed `tools` model keeps them (#314).
  if (count === TOOL_FAILURE_THRESHOLD && toolCapabilityCache.get(lastHostKey(model)) !== true) {
    logger.warn(`[SideCar] Model "${model}" has not used tools after ${count} attempts — disabling tool sending`);
  }
}

/** Record that a model successfully used tools (resets failure count). */
export function recordToolSuccess(model: string): void {
  toolSupportFailures.delete(model);
}

/**
 * Synchronous tool support check. Uses probed capabilities + runtime failure tracking.
 * For accurate results, call probeModelToolSupport() first (e.g. during model loading).
 */
export function modelSupportsTools(model: string): boolean {
  return supportsTools(lastHostKey(model), model);
}

// ---------------------------------------------------------------------------
// Ollama native API types
// ---------------------------------------------------------------------------

interface OllamaMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  images?: string[];
  tool_calls?: OllamaToolCall[];
  /** On a tool message: the tool that produced it. Some model templates
   *  (Muse Glimmer 1.5) refuse a tool message with neither this nor an ID. */
  tool_name?: string;
  /** On a tool message: the `id` of the call it answers. */
  tool_call_id?: string;
}

interface OllamaToolCall {
  id?: string;
  function: {
    name: string;
    arguments: Record<string, unknown>;
  };
}

interface OllamaChatChunk {
  model: string;
  message: {
    role: string;
    content: string;
    /** Native thinking field used by models like GLM that don't use <think> tags. */
    thinking?: string;
    tool_calls?: OllamaToolCall[];
  };
  done: boolean;
  done_reason?: string;
  /** Token accounting, present on the final (done:true) chunk. */
  prompt_eval_count?: number;
  eval_count?: number;
}

// ---------------------------------------------------------------------------
// Message format conversion
// ---------------------------------------------------------------------------

/**
 * Convert our internal ChatMessage[] (Anthropic format) to Ollama's message format.
 * Key differences:
 *   - Ollama uses plain string content, not content block arrays
 *   - Tool results are sent as role:"tool" messages
 *   - Tool calls are in message.tool_calls, not content blocks
 */
function toOllamaMessages(input: ChatMessage[], systemPrompt: string): OllamaMessage[] {
  const result: OllamaMessage[] = [];
  // A call without its result, or a result without its call, is rendered into
  // the prompt as if it were real; pair them first (#642).
  const messages = repairDanglingToolUses(input);

  if (systemPrompt) {
    result.push({ role: 'system', content: systemPrompt });
  }

  // Tool name of every call, so each result can say which tool produced it.
  const toolNames = new Map<string, string>();
  for (const msg of messages) {
    if (typeof msg.content === 'string') continue;
    for (const block of msg.content) {
      if (block.type === 'tool_use') toolNames.set(block.id, block.name);
    }
  }

  for (const msg of messages) {
    if (typeof msg.content === 'string') {
      result.push({ role: msg.role, content: msg.content });
      continue;
    }

    // Content block array — need to decompose
    const blocks = msg.content as ContentBlock[];

    if (msg.role === 'user') {
      // User messages may contain tool_result blocks (from agent loop)
      const toolResults = blocks.filter((b) => b.type === 'tool_result');
      const textBlocks = blocks.filter((b) => b.type === 'text');
      const imageBlocks = blocks.filter((b) => b.type === 'image');

      // Emit tool result messages
      for (const tr of toolResults) {
        if (tr.type === 'tool_result') {
          const toolMsg: OllamaMessage = { role: 'tool', content: tr.content, tool_call_id: tr.tool_use_id };
          const toolName = toolNames.get(tr.tool_use_id);
          if (toolName) toolMsg.tool_name = toolName;
          result.push(toolMsg);
        }
      }

      // Emit text/image as user message
      if (textBlocks.length > 0 || imageBlocks.length > 0) {
        const text = textBlocks.map((b) => (b.type === 'text' ? b.text : '')).join('\n');
        const images = imageBlocks
          .filter((b) => b.type === 'image')
          .map((b) => (b.type === 'image' ? b.source.data : ''));
        const userMsg: OllamaMessage = { role: 'user', content: text };
        if (images.length > 0) {
          userMsg.images = images;
        }
        result.push(userMsg);
      }
    } else {
      // Assistant messages may contain text + tool_use blocks
      const textParts: string[] = [];
      const toolCalls: OllamaToolCall[] = [];

      for (const block of blocks) {
        if (block.type === 'text') {
          textParts.push(block.text);
        } else if (block.type === 'tool_use') {
          toolCalls.push({
            id: block.id,
            function: {
              name: block.name,
              arguments: block.input,
            },
          });
        }
      }

      const assistantMsg: OllamaMessage = {
        role: 'assistant',
        content: textParts.join('\n'),
      };
      if (toolCalls.length > 0) {
        assistantMsg.tool_calls = toolCalls;
      }
      result.push(assistantMsg);
    }
  }

  return result;
}

/**
 * Convert our ToolDefinition[] to Ollama's tool format.
 */
// ---------------------------------------------------------------------------
// OllamaBackend
// ---------------------------------------------------------------------------

/**
 * Backend for Ollama's native /api/chat endpoint.
 * Uses NDJSON streaming and Ollama's tool call format.
 */
/**
 * Ollama reports a failure that happens AFTER the 200 response has started
 * (out of memory mid-generation, a runner crash, a template error) as an
 * NDJSON line `{"error": "…"}`. Those lines were parsed as empty chunks and
 * skipped: the real error was lost and the turn recorded as a success.
 */
/**
 * Ollama 500s that will fail the same way however often they are retried:
 * not enough memory to load the model, a model output it cannot parse as a
 * tool call, a broken template, an unknown model or tool, an unsupported
 * feature. Retrying
 * these three times only delayed the error by the backoff.
 */
const DETERMINISTIC_OLLAMA_ERROR =
  /requires more system memory|error parsing tool call|template|not found|does not support|invalid (?:option|parameter|request)/i;

/** fetchWithRetry hook: retry an Ollama error status only if it may be transient. */
async function ollamaErrorIsRetryable(response: Response): Promise<boolean> {
  let text = '';
  try {
    text = await response.clone().text();
  } catch {
    return true; // can't tell: keep the default (retry)
  }
  return !DETERMINISTIC_OLLAMA_ERROR.test(text);
}

function throwIfStreamError(chunk: unknown): void {
  const err = (chunk as { error?: unknown } | null)?.error;
  if (typeof err === 'string' && err) throw new Error(`Ollama error: ${err}`);
}

export class OllamaBackend implements ApiBackend {
  private readonly baseUrl: string;

  constructor(baseUrl: string) {
    this.baseUrl = ollamaApiRoot(baseUrl);
  }

  private get chatUrl(): string {
    return `${this.baseUrl}/api/chat`;
  }

  /** The `think` value for this request (#655); undefined sends none. */
  private async resolveThink(model: string, effort: ThinkingEffort): Promise<boolean | string | undefined> {
    if (effort === 'default') return undefined;
    return resolveOllamaThink(effort, await getOllamaThinkingValues(this.baseUrl, model), model);
  }

  async *streamChat(
    model: string,
    systemPrompt: string,
    messages: ChatMessage[],
    signal?: AbortSignal,
    tools?: ToolDefinition[],
  ): AsyncGenerator<StreamEvent> {
    // #672: opt-in record of a thinking-only turn's raw stream; undefined when off.
    const capture = OllamaRawCapture.fromEnv(model);
    if (!capture) {
      yield* this.streamChatEvents(model, systemPrompt, messages, signal, tools);
      return;
    }
    try {
      for await (const event of this.streamChatEvents(model, systemPrompt, messages, signal, tools, capture)) {
        capture.observe(event);
        yield event;
      }
    } finally {
      if (!signal?.aborted) {
        const file = capture.finish();
        if (file) logger.info(`[SideCar] Ollama raw capture: thinking-only turn saved to ${file}`);
      }
    }
  }

  private async *streamChatEvents(
    model: string,
    systemPrompt: string,
    messages: ChatMessage[],
    signal?: AbortSignal,
    tools?: ToolDefinition[],
    capture?: OllamaRawCapture,
  ): AsyncGenerator<StreamEvent> {
    const {
      agentTemperature,
      agentSeed,
      ollamaNumCtx,
      ollamaDisableThinking,
      thinkingEffort,
      promptPruningEnabled,
      promptPruningMaxToolResultTokens,
      maxOutputTokens = AGENT_MAX_OUTPUT_TOKENS,
    } = getConfig();
    const numCtx = await this.resolveNumCtx(model, ollamaNumCtx);
    const think = await this.resolveThink(model, effectiveThinkingEffort({ thinkingEffort, ollamaDisableThinking }));
    // Neutralize presence/frequency penalties. Some models ship aggressive
    // penalty defaults in their Ollama Modelfile (e.g. qwen3.5's `presence_penalty
    // 1.5`), which sabotage structured tool-call generation: the XML tool format
    // repeats tokens like `<parameter>`/`</parameter>`, and a positive presence
    // penalty pushes the model off-format, producing malformed XML that Ollama's
    // native parser rejects with a 500 (~75% of tool turns on qwen3.5). Explicitly
    // sending 0 overrides the Modelfile default and makes tool calling reliable.
    // Correct for agentic coding regardless of model — code and tool-call syntax
    // are legitimately repetitive and should never be penalized.
    // Bound the turn. Without this a verbose model generates until it decides
    // to stop; measured live at 3,400+ tokens in one turn on gemma4:12b, which
    // at 14 t/s is minutes of wall-clock nothing interrupts.
    // Reasoning counts against num_predict, and generating past num_ctx makes
    // Ollama shift out the OLDEST context (the system prompt) -- so the cap is
    // the setting, fitted to the room the prompt leaves. SIDECAR_NUM_PREDICT
    // still pins it exactly for benchmarks.
    const envPredict = process.env.SIDECAR_NUM_PREDICT;
    const numPredict =
      envPredict !== undefined && envPredict !== '' && Number.isFinite(Number(envPredict)) && Number(envPredict) > 0
        ? Number(envPredict)
        : fitOutputBudget(
            maxOutputTokens,
            numCtx,
            // The tool catalog is part of the prompt: left out, a nearly full
            // window got an output cap that ran past num_ctx (#558).
            estimateRequestTokens(
              systemPrompt,
              messages,
              0,
              supportsTools(hostModelKey(this.baseUrl, model), model) ? tools : undefined,
            ),
          );
    const options: Record<string, unknown> = {
      temperature: agentTemperature,
      num_ctx: numCtx,
      num_predict: numPredict,
      presence_penalty: 0,
      frequency_penalty: 0,
    };
    // Reproducible-run seed: config `sidecar.agentSeed`, or the headless
    // `SIDECAR_AGENT_SEED` env fallback (benchmarks run without VS Code settings).
    // Unseeded in production (both absent) so normal use keeps sampling variety.
    const envSeed = process.env.SIDECAR_AGENT_SEED;
    const seed = agentSeed ?? (envSeed !== undefined && envSeed !== '' ? Number(envSeed) : null);
    if (seed !== null && Number.isFinite(seed)) options.seed = seed;
    const numGpu = envNumGpu();
    if (numGpu !== null) options.num_gpu = numGpu;
    // The pruner was wired into the Anthropic, Bedrock and OpenAI backends but
    // never into this one, so the local path -- SideCar's default, and the one
    // every benchmark run uses -- had no tool-result cap and no dedup at all.
    // Measured over 102 SWE-bench task-runs: read_file alone returned 512KB,
    // of which 105KB was identical re-reads of an unchanged file.
    const dedupExemptTools = tools
      ? new Set(tools.filter((t) => t.nondeterministicOutput).map((t) => t.name))
      : undefined;
    const pruned = prunePrompt(systemPrompt, messages, {
      enabled: promptPruningEnabled,
      maxToolResultTokens: promptPruningMaxToolResultTokens,
      dedupExemptTools,
    });
    const pruneLog = formatPruneStats(pruned.stats);
    if (pruneLog) logger.info(`[SideCar] ${pruneLog}`);
    const body: Record<string, unknown> = {
      model,
      messages: toOllamaMessages(pruned.messages, pruned.systemPrompt),
      stream: true,
      options,
      // Thinking: ON by default for every model that supports it; off only
      // when the user opts out (`sidecar.ollama.disableThinking`, or the chat
      // header switch). `think` is a TOP-LEVEL /api/chat field -- Ollama
      // ignores option keys it doesn't recognise, so `options.think` never
      // turned anything off (#469).
      // #655: or a thinking level, sent only when the model lists it.
      ...(think !== undefined ? { think } : {}),
      // Keep the model warm between requests — every request refreshes the
      // TTL, so an active session never pays the 10-60s cold-reload penalty
      // (Ollama's default unload is only 5 min idle). BOUNDED, never -1:
      // a permanent pin accumulates across model switches — observed live,
      // a gemma4 → llama3.2 → gemma4 dogfood session pinned every model it
      // touched (expires_at literally in year 2318) until the machine choked.
      // 30 min idle is where a cold reload becomes acceptable.
      keep_alive: '30m',
    };

    if (tools && tools.length > 0) {
      if (supportsTools(hostModelKey(this.baseUrl, model), model)) {
        body.tools = toFunctionTools(tools);
      } else {
        yield {
          type: 'warning',
          message: `⚠️ Model "${model}" does not support tools. Tool calling is disabled for this model.`,
        };
      }
    }

    capture?.setRequest(this.chatUrl, body);
    const response = await sidecarFetch(
      this.chatUrl,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      },
      { label: 'ollama', retry: { isRetryable: ollamaErrorIsRetryable } },
    );

    if (!response.ok) {
      const errorText = await response.text().catch(() => '');

      // If Ollama says the model doesn't support tools, update both caches
      if (response.status === 400 && errorText.includes('does not support tools')) {
        toolCapabilityCache.set(hostModelKey(this.baseUrl, model), false);
        toolSupportFailures.set(model, TOOL_FAILURE_THRESHOLD);
        logger.warn(`[SideCar] Model "${model}" does not support tools — disabling tool sending`);
      }

      // Ollama 500: model called a tool that wasn't in the provided list.
      // Happens in restricted modes (e.g. plan mode) where only a subset of
      // tools are sent. Yield a synthetic warning instead of crashing the loop
      // so the model can see the error and recover without the loop throwing.
      if (response.status === 500) {
        // Inside the JSON error body: the name may hold an apostrophe or run
        // long when the model wrote prose in the name slot (#501).
        const toolNotFoundMatch = errorText.match(/"tool '((?:[^"\\]|\\.)+)' not found"/);
        if (toolNotFoundMatch) {
          const raw = toolNotFoundMatch[1];
          const toolName = raw.length > 80 ? `${raw.slice(0, 80)}…` : raw;
          yield {
            type: 'text',
            text: `\n\n⚠️ Tool '${toolName}' is not available in the current mode. Do not call it — use a different approach.`,
          };
          return;
        }
      }

      throw new Error(
        `Ollama request failed: ${response.status} ${response.statusText}${errorText ? ` — ${errorText}` : ''}`,
      );
    }

    if (!response.body) {
      throw new Error('Ollama returned an empty response body');
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let toolCallCounter = 0;
    let sawToolCall = false;
    let sawDoneChunk = false;
    const thinkState: ThinkTagState = { insideThinkTag: false };
    const textToolState: TextToolCallState = createTextToolCallState(tools);

    try {
      let buffer = '';
      while (true) {
        const { done, value } = await abortableRead(reader, signal);
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          capture?.record(trimmed);

          let chunk: OllamaChatChunk;
          try {
            chunk = JSON.parse(trimmed) as OllamaChatChunk;
          } catch {
            logger.warn('[SideCar] Ollama: failed to parse NDJSON line:', trimmed.slice(0, 200));
            continue;
          }
          throwIfStreamError(chunk);

          // Emit native thinking field (used by models like GLM-4 that put
          // their chain-of-thought in message.thinking rather than <think>
          // tags inside message.content). Emitting these events keeps the
          // per-event stall timer alive while the model reasons.
          if (chunk.message?.thinking) {
            yield { type: 'thinking', thinking: chunk.message.thinking };
          }

          // Emit text content, parsing <think> tags for reasoning models
          // and intercepting XML-style text tool calls from models that
          // don't use Ollama's native tool_calls field (e.g. qwen3-coder).
          let emittedToolCallThisChunk = false;
          if (chunk.message?.content) {
            // A text-form call being collected yields nothing until it closes.
            if (textToolState.inBody) yield { type: 'keepalive' };
            for (const ev of parseThinkTags(chunk.message.content, thinkState)) {
              if (ev.type === 'text') {
                for (const sub of parseTextToolCallsStream(ev.text, textToolState)) {
                  if (sub.type === 'tool_use') {
                    sawToolCall = true;
                    emittedToolCallThisChunk = true;
                  }
                  yield sub;
                }
              } else {
                yield ev;
              }
            }
          }

          // Emit native tool calls
          if (chunk.message?.tool_calls) {
            for (const tc of chunk.message.tool_calls) {
              const toolUse: ToolUseContentBlock = {
                type: 'tool_use',
                id: `ollama_tc_${toolCallCounter++}`,
                name: tc.function.name,
                input: tc.function.arguments,
              };
              yield { type: 'tool_use', toolUse };
              emittedToolCallThisChunk = true;
              sawToolCall = true;
            }
          }

          // Emit stop when done.
          // Ollama may set done_reason to 'stop' (clean end), 'length' (max tokens),
          // or omit it entirely when tool calls happen. See ollamaStopReason.
          if (chunk.done) {
            sawDoneChunk = true;
            // Surface Ollama's actual token counts so the loop uses real numbers
            // (adaptive first-token timeout, compression) instead of char estimates,
            // and observability can see the true prompt size per turn.
            if (chunk.prompt_eval_count !== undefined || chunk.eval_count !== undefined) {
              yield {
                type: 'usage',
                model: chunk.model,
                usage: {
                  inputTokens: chunk.prompt_eval_count ?? 0,
                  outputTokens: chunk.eval_count ?? 0,
                  cacheCreationInputTokens: 0,
                  cacheReadInputTokens: 0,
                },
              };
            }
            yield {
              type: 'stop',
              stopReason: ollamaStopReason(chunk.done_reason, sawToolCall || emittedToolCallThisChunk),
              ...(chunk.done_reason !== undefined ? { providerStopReason: chunk.done_reason } : {}),
            };
          }
        }
      }

      // Ollama normally terminates every JSON object with \n. If it doesn't,
      // the last line sits unparsed in the buffer when the reader closes.
      // Attempt to parse it so the done:true chunk is never silently dropped.
      const trailing = buffer.trim();
      if (trailing) {
        capture?.record(trailing);
        // Checked before the parse below, whose catch would swallow the throw.
        let trailingChunk: unknown = null;
        try {
          trailingChunk = JSON.parse(trailing);
        } catch {
          /* unparseable: logged below */
        }
        throwIfStreamError(trailingChunk);
        try {
          const chunk = JSON.parse(trailing) as OllamaChatChunk;
          if (chunk.done) {
            sawDoneChunk = true;
            if (chunk.prompt_eval_count !== undefined || chunk.eval_count !== undefined) {
              yield {
                type: 'usage',
                model: chunk.model,
                usage: {
                  inputTokens: chunk.prompt_eval_count ?? 0,
                  outputTokens: chunk.eval_count ?? 0,
                  cacheCreationInputTokens: 0,
                  cacheReadInputTokens: 0,
                },
              };
            }
            yield {
              type: 'stop',
              stopReason: ollamaStopReason(chunk.done_reason, sawToolCall),
              ...(chunk.done_reason !== undefined ? { providerStopReason: chunk.done_reason } : {}),
            };
          }
        } catch {
          logger.warn('[SideCar] Ollama: stream ended with unparsed trailing data:', trailing.slice(0, 200));
        }
      }

      // If the stream closed without ever sending done:true, the connection
      // was dropped or the response was truncated. Surface this explicitly
      // rather than letting the caller treat it as a clean end_turn.
      if (!sawDoneChunk && !signal?.aborted) {
        logger.warn('[SideCar] Ollama: stream closed without a done:true chunk — response may be truncated');
        yield {
          type: 'warning',
          message: 'Ollama stream closed without a completion signal — the response may be truncated.',
        };
        yield { type: 'stop', stopReason: 'error' };
      }

      // Drain any text still buffered by the streaming tool-call parser
      // (e.g. a trailing partial marker that never completed into a real block).
      yield* flushTextToolCallsStream(textToolState);

      // If stream ended inside an unclosed <think> tag, the content was already
      // yielded as thinking events. Emit a note so the UI can finalize the block.
      if (thinkState.insideThinkTag) {
        yield { type: 'thinking', thinking: '\n(end of reasoning)' };
      }
    } finally {
      try {
        reader.cancel().catch(() => {});
      } catch {
        reader.releaseLock();
      }
    }
  }

  /**
   * The context window to request for `model`. Every request to a model must
   * send the same num_ctx: Ollama reloads the model whenever it differs from
   * the loaded instance's, and a request with none gets the server default
   * (often 2-4 K) and is silently truncated to it.
   */
  private async resolveNumCtx(
    model: string,
    ollamaNumCtx: number | null | undefined,
    probe: false,
  ): Promise<number | null>;
  private async resolveNumCtx(model: string, ollamaNumCtx: number | null | undefined, probe?: true): Promise<number>;
  private async resolveNumCtx(
    model: string,
    ollamaNumCtx: number | null | undefined,
    probe = true,
  ): Promise<number | null> {
    const overrideNumCtx = ollamaNumCtxOverride(ollamaNumCtx);
    const hasOverride = overrideNumCtx !== null;
    // Without an override the model's real window has to be known, so probe it
    // here rather than trusting some earlier caller to have done it.
    if (!hasOverride && probe) await ensureNumCtxProbed(this.baseUrl, model);
    const probedNumCtx = numCtxCache.get(hostModelKey(this.baseUrl, model)) ?? null;
    // Without probing, an unknown window stays unknown rather than defaulting.
    if (!hasOverride && !probe && probedNumCtx === null) return null;
    // Use the probed num_ctx, floored at 32 768 (models that report < 32 K still
    // get a full 32 K window) and capped per-model (contextCapForModel): the
    // general ceiling is 128 K, but global-attention models get lower caps —
    // llama3.2 at 131 K allocated a 17.4 GB KV for a 2 GB model (observed
    // live). An explicit override wins outright, in both directions.
    const numCtx = hasOverride
      ? (overrideNumCtx as number)
      : Math.min(Math.max(probedNumCtx ?? 0, 32_768), contextCapForModel(model));
    return numCtx;
  }

  /**
   * The context window this backend sends as `num_ctx` for `model`: the
   * pinned override, else the probed window floored at 32K and capped per
   * model. The loop's budget reads this, so the budget and the request cannot
   * disagree (#558). The budget used to be computed separately, with no cap
   * for a remote server, and budgeted 262K against a 131K request.
   */
  contextWindow(model: string, ollamaNumCtx: number | null | undefined): Promise<number> {
    return this.resolveNumCtx(model, ollamaNumCtx);
  }

  async complete(
    model: string,
    systemPrompt: string,
    messages: ChatMessage[],
    maxTokens: number = 256,
    signal?: AbortSignal,
    responseFormat?: ResponseFormat,
  ): Promise<string> {
    const completeCfg = getConfig();
    const prunedComplete = prunePrompt(systemPrompt, messages, {
      enabled: completeCfg.promptPruningEnabled,
      maxToolResultTokens: completeCfg.promptPruningMaxToolResultTokens,
    });
    const body: Record<string, unknown> = {
      model,
      messages: toOllamaMessages(prunedComplete.messages, prunedComplete.systemPrompt),
      stream: false,
    };
    // Known from the chat that ran first (the usual case for a summarizer or
    // repair call) or from the override; no extra probe round-trip here.
    const completeNumCtx = await this.resolveNumCtx(model, completeCfg.ollamaNumCtx, false);
    const completeNumGpu = envNumGpu();
    // `maxTokens` is sent only with thinking off: num_predict covers the
    // thinking too, so with thinking on a 256-token cap can leave no answer
    // (#421).
    const completeThink = await this.resolveThink(model, effectiveThinkingEffort(completeCfg));
    const completeNumPredict = completeThink === false ? maxTokens : null;
    if (completeNumCtx !== null || completeNumGpu !== null || completeNumPredict !== null) {
      body.options = {
        ...(completeNumCtx !== null ? { num_ctx: completeNumCtx } : {}),
        ...(completeNumGpu !== null ? { num_gpu: completeNumGpu } : {}),
        ...(completeNumPredict !== null ? { num_predict: completeNumPredict } : {}),
      };
    }
    // The user's thinking switch, which these calls skipped. `think` is a
    // top-level /api/chat field, not a model option.
    if (completeThink !== undefined) body.think = completeThink;
    // V3: Ollama enforces structured output via the `format` field — 'json'
    // for any valid JSON, or a JSON-schema object to constrain the shape.
    if (responseFormat !== undefined) {
      body.format = responseFormat;
    }

    const response = await sidecarFetch(
      this.chatUrl,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal,
      },
      { label: 'ollama', retry: { isRetryable: ollamaErrorIsRetryable } },
    );

    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      throw new Error(
        `Ollama request failed: ${response.status} ${response.statusText}${errorText ? ` — ${errorText}` : ''}`,
      );
    }

    const data = (await response.json()) as OllamaChatChunk;
    return data.message.content ?? '';
  }

  async completeFIM(
    model: string,
    prefix: string,
    suffix: string,
    maxTokens: number,
    signal?: AbortSignal,
  ): Promise<string> {
    const generateUrl = `${this.baseUrl}/api/generate`;
    // Same num_ctx/num_gpu as the chat requests to this model (when known; no
    // probe on the keystroke path). Without them, with the chat model as the
    // completion model (the default), each completion reloaded it at the
    // server default and the next chat turn reloaded it again (#421).
    const fimNumCtx = await this.resolveNumCtx(model, getConfig().ollamaNumCtx, false);
    const fimNumGpu = envNumGpu();
    const response = await sidecarFetch(
      generateUrl,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model,
          prompt: prefix,
          suffix,
          stream: false,
          options: {
            num_predict: maxTokens,
            ...(fimNumCtx !== null ? { num_ctx: fimNumCtx } : {}),
            ...(fimNumGpu !== null ? { num_gpu: fimNumGpu } : {}),
          },
        }),
        signal,
      },
      { label: 'ollama-fim' },
    );

    if (!response.ok) {
      const errorText = await response.text().catch(() => '');
      throw new Error(`FIM request failed: ${response.status}${errorText ? ` — ${errorText}` : ''}`);
    }

    const data = (await response.json()) as { response: string };
    return data.response ?? '';
  }
}
