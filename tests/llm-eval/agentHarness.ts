import * as fs from 'node:fs';
import * as path from 'node:path';
import type { AgentCallbacks, AgentOptions } from '../../src/agent/loop.js';
import { parsePlanFromText } from '../../src/agent/plans/externalPlan.js';
import type { ChatMessage } from '../../src/ollama/types.js';
import { ToolRuntime } from '../../src/agent/tools/runtime.js';
import { buildRepoIndex, retrieveContext } from '../../bench/swe/rag.js';
import { createTurnLoopSession } from './agentTurnLoop.js';
import { installSandbox, type WorkspaceFixture } from './workspaceSandbox.js';
import type { AgentEvalCase, AgentCaseResult, TrajectoryEvent } from './agentTypes.js';
import { scoreAgentCase } from './agentScorers.js';
import { buildBaseSystemPrompt } from '../../src/webview/handlers/basePrompt.js';
import { getConfig } from '../../src/config/settings.js';
import { detectProvider } from '../../src/config/settings/backends.js';
import { getOllamaVisionSupport } from '../../src/ollama/ollamaBackend.js';
import { needsColdStart } from '../../src/config/modelAgentBehavior.js';
import { startSuspendWatch } from '../../bench/swe/hostSuspend.js';
import type { AgentDecision } from '../../src/agent/decisions.js';

// ---------------------------------------------------------------------------
// Agent-loop eval runner.
//
// Drives one AgentEvalCase end-to-end:
//
//   1. Pick a backend + model from env vars (defaults to local Ollama
//      because agent-loop evals burn real tokens and we want the
//      default dev experience to be free).
//   2. Install the workspace sandbox so tool calls land in a temp
//      dir instead of the real project tree.
//   3. Construct a SideCarClient pointed at the chosen backend.
//   4. Build trajectory-recording AgentCallbacks.
//   5. Invoke runAgentLoop with approvalMode='autonomous' so tools
//      execute without the interactive confirmation modal.
//   6. Tear down the sandbox, tally the trajectory against the
//      case's expectations, and return an AgentCaseResult.
//
// Failure modes are surfaced distinctly: infra errors (backend
// unreachable, sandbox setup failed) throw up to the caller, which
// the vitest runner treats as "not a regression, infra broke"; case
// failures (the model's trajectory didn't match expectations) return
// a result with passed=false and the scorer's failure list. This
// mirrors prompt.eval.ts's split between "network failed" and
// "response regressed".
// ---------------------------------------------------------------------------

/** Where to point the SideCarClient for the eval run. */
export interface AgentEvalBackend {
  readonly name: 'ollama' | 'anthropic' | 'openai' | 'groq' | 'fireworks' | 'openrouter' | 'gemini';
  available(): boolean;
  baseUrl(): string;
  apiKey(): string;
  defaultModel(): string;
}

class OllamaAgentBackend implements AgentEvalBackend {
  readonly name = 'ollama' as const;
  available(): boolean {
    // We can't reliably probe the daemon synchronously without adding
    // async to the signature, so treat Ollama as "available unless
    // explicitly disabled". The actual connection error surfaces in
    // the first streamChat call with a clear message.
    const b = process.env.SIDECAR_EVAL_BACKEND;
    return (
      b !== 'anthropic' && b !== 'openai' && b !== 'groq' && b !== 'fireworks' && b !== 'openrouter' && b !== 'gemini'
    );
  }
  baseUrl(): string {
    return process.env.SIDECAR_EVAL_BASE_URL || 'http://localhost:11434';
  }
  apiKey(): string {
    return 'ollama';
  }
  defaultModel(): string {
    return process.env.SIDECAR_EVAL_MODEL || 'ministral-3:latest';
  }
}

class AnthropicAgentBackend implements AgentEvalBackend {
  readonly name = 'anthropic' as const;
  available(): boolean {
    return Boolean(process.env.ANTHROPIC_API_KEY);
  }
  baseUrl(): string {
    return process.env.SIDECAR_EVAL_BASE_URL || 'https://api.anthropic.com';
  }
  apiKey(): string {
    return process.env.ANTHROPIC_API_KEY || '';
  }
  defaultModel(): string {
    return process.env.SIDECAR_EVAL_MODEL || 'claude-haiku-4-5-20251001';
  }
}

class OpenAIAgentBackend implements AgentEvalBackend {
  readonly name = 'openai' as const;
  available(): boolean {
    return Boolean(process.env.OPENAI_API_KEY);
  }
  baseUrl(): string {
    return process.env.SIDECAR_EVAL_BASE_URL || 'https://api.openai.com';
  }
  apiKey(): string {
    return process.env.OPENAI_API_KEY || '';
  }
  defaultModel(): string {
    return process.env.SIDECAR_EVAL_MODEL || 'gpt-4o-mini';
  }
}

class GroqAgentBackend implements AgentEvalBackend {
  readonly name = 'groq' as const;
  available(): boolean {
    return Boolean(process.env.GROQ_API_KEY);
  }
  baseUrl(): string {
    return process.env.SIDECAR_EVAL_BASE_URL || 'https://api.groq.com/openai';
  }
  apiKey(): string {
    return process.env.GROQ_API_KEY || '';
  }
  defaultModel(): string {
    return process.env.SIDECAR_EVAL_MODEL || 'openai/gpt-oss-120b';
  }
}

class FireworksAgentBackend implements AgentEvalBackend {
  readonly name = 'fireworks' as const;
  available(): boolean {
    return Boolean(process.env.FIREWORKS_API_KEY);
  }
  baseUrl(): string {
    return process.env.SIDECAR_EVAL_BASE_URL || 'https://api.fireworks.ai/inference';
  }
  apiKey(): string {
    return process.env.FIREWORKS_API_KEY || '';
  }
  defaultModel(): string {
    return process.env.SIDECAR_EVAL_MODEL || 'accounts/fireworks/models/deepseek-v4-pro';
  }
}

class OpenRouterAgentBackend implements AgentEvalBackend {
  readonly name = 'openrouter' as const;
  available(): boolean {
    return Boolean(process.env.OPENROUTER_API_KEY);
  }
  baseUrl(): string {
    return process.env.SIDECAR_EVAL_BASE_URL || 'https://openrouter.ai/api';
  }
  apiKey(): string {
    return process.env.OPENROUTER_API_KEY || '';
  }
  defaultModel(): string {
    return process.env.SIDECAR_EVAL_MODEL || 'google/gemini-2.5-flash';
  }
}

class GeminiAgentBackend implements AgentEvalBackend {
  readonly name = 'gemini' as const;
  available(): boolean {
    return Boolean(process.env.GEMINI_API_KEY);
  }
  baseUrl(): string {
    return process.env.SIDECAR_EVAL_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta/openai';
  }
  apiKey(): string {
    return process.env.GEMINI_API_KEY || '';
  }
  defaultModel(): string {
    return process.env.SIDECAR_EVAL_MODEL || 'gemini-2.5-flash';
  }
}

export const AGENT_BACKENDS: Record<string, AgentEvalBackend> = {
  ollama: new OllamaAgentBackend(),
  anthropic: new AnthropicAgentBackend(),
  openai: new OpenAIAgentBackend(),
  groq: new GroqAgentBackend(),
  fireworks: new FireworksAgentBackend(),
  openrouter: new OpenRouterAgentBackend(),
  gemini: new GeminiAgentBackend(),
};

/**
 * Pick the first available agent-eval backend. Preference order:
 *   1. Explicit SIDECAR_EVAL_BACKEND env var
 *   2. Ollama (default — free, local, no env var required)
 *   3. Anthropic (if key present)
 *   4. OpenAI (if key present)
 *
 * Returns null only when an explicit backend was requested but its
 * credentials are missing. The default Ollama path always reports
 * available (actual reachability surfaces as a streamChat error).
 */
export function pickAgentBackend(): AgentEvalBackend | null {
  const explicit = process.env.SIDECAR_EVAL_BACKEND;
  if (explicit && AGENT_BACKENDS[explicit]) {
    const b = AGENT_BACKENDS[explicit];
    return b.available() ? b : null;
  }
  // Ollama first (always-on default), then paid backends as fallback.
  for (const name of ['ollama', 'anthropic', 'openai'] as const) {
    const b = AGENT_BACKENDS[name];
    if (b.available()) return b;
  }
  return null;
}

/**
 * Per-case wall-clock budget. Set SIDECAR_EVAL_CASE_TIMEOUT (milliseconds) to
 * override. Distinct from the ITERATION ceiling (`DEFAULT_MAX_ITERATIONS`,
 * raised to 50) — a run can finish well inside its iteration budget and still
 * be cut off by this one, and conflating the two hides which limit bound a
 * result.
 */
export const DEFAULT_CASE_TIMEOUT_MS = (() => {
  const raw = process.env.SIDECAR_EVAL_CASE_TIMEOUT;
  const parsed = raw ? parseInt(raw, 10) : NaN;
  // Was 120s, then 300s when evals moved to THINKING ON — matching the shipped
  // default (`sidecar.ollama.disableThinking` is false for real users). Extended
  // reasoning costs ~25-30s per turn, so the old 120s budget traded a known bias
  // for a worse one: timeouts that read as capability failures.
  //
  // 600s now, because 300s was still binding and was measured doing so:
  //   - ministral-3 hit it on ~29% of its cases in the 2026-08-04 sweep
  //   - claude-sonnet-5 hit it on `run-tests-after-fix` at 300006ms — a
  //     FRONTIER model brushing the cap on a case whose whole purpose is
  //     shelling out to a test runner
  //
  // That last one is the argument. A limit a frontier model reaches is not
  // separating capable models from incapable ones, it is measuring how long a
  // subprocess takes. Nothing observed needed more than 600s once the machine
  // stayed awake.
  //
  // A cap-hit is NOT automatically a failure: the abort stops the loop and the
  // workspace is scored as it stands, so a truncated run can still pass — which
  // is exactly why this was easy to miss.
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 600_000;
})();

/**
 * Config overrides applied to EVERY case in this process, on top of each
 * case's own `configOverrides` (env wins). Lets any eval file sweep feature
 * flags without editing cases:
 *
 *   SIDECAR_EVAL_CONFIG_OVERRIDES='{"impactGateEnabled":true}' npm run eval:guardprobe
 *   SIDECAR_EVAL_CONFIG_OVERRIDES='{"planExternalizedEnabled":true}' npm run eval:smoke
 *
 * Malformed JSON throws at module load — a silent fallback would run the
 * whole sweep under the wrong arm and label the results as if it hadn't.
 */
/**
 * Prompt-surface ablation knobs. The three layers a local model pays for every
 * turn — system prompt, tool catalog, gates — are separately switchable so a
 * sweep can ask "what does this layer buy?" instead of guessing.
 *
 * Measured 2026-08-19 on gemma4:e4b: the same one-line edit took 3 turns with a
 * 189-token prompt surface and 13 turns with SideCar's full 12,597-token one,
 * with NO gates or hooks involved. The cost lives in the surface, and nothing
 * could vary it, so nothing could measure it.
 *
 * SIDECAR_EVAL_SYSTEM_PROMPT: 'full' (default) | 'minimal' | 'none'
 * SIDECAR_EVAL_TOOL_TIER:     'full' (default) | 'read'
 *
 * Gates need no knob here — SIDECAR_EVAL_CONFIG_OVERRIDES already reaches them.
 */
/**
 * RAG orientation: inject the top-k semantically-retrieved symbol bodies into
 * the first user message, the way the SWE harness does, instead of leaving the
 * model to search for itself.
 *
 * Both harnesses already build the SAME index — `project_knowledge_search` works
 * in every case — so this knob is NOT "retrieval on/off". It is "pre-retrieved
 * context injected vs the model asking". Those are different interventions and
 * were being conflated.
 *
 * Worth measuring rather than assuming: on SWE-bench the orientation block ran
 * 2,700-9,600 chars and retrieval recall MISSED the gold file 29% of the time,
 * so a third of those injections point a small model at the wrong code inside a
 * window it cannot spare.
 *
 * SIDECAR_EVAL_RAG_ORIENTATION: unset/'0' (default off) | '1' | a topK integer
 */
/**
 * Simulated production-style SEMANTIC retrieval injection.
 *
 * Production runs a `SemanticRetriever` over the workspace code index and
 * injects the hits — symbol bodies with a provenance label (`vector: 0.823`),
 * graph-expanded outward over `calls` edges. `adaptiveGraphDepth` gives depth 2
 * at >=65,536 context, so gemma4 at 128k receives the WIDEST expansion.
 *
 * On/off is not the decisive experiment. Injecting 40,000 chars of irrelevant
 * reference code costs nothing measurable, while 4,366 chars of semantically
 * retrieved symbols took a case from 10/10 to 4/10. The harm is not volume — it
 * is retrieval pointing confidently at the WRONG place. So the arm that decides
 * the fix separates a retrieval HIT from a MISS:
 *
 *   off   — no injection (baseline)
 *   hit   — inject the region the correct edit actually touches
 *   miss  — inject plausible neighbors that are NOT the target (the 29% case)
 *
 *   hit >= off and miss < off  -> retrieval helps when right; gate on confidence
 *   hit ~= off and miss < off  -> retrieval never helps, only hurts; remove it
 *   both < off                 -> injection itself harms; remove it
 *
 * SIDECAR_EVAL_RETRIEVAL_SIM=off|hit|miss
 */
const ENV_RETRIEVAL_SIM = (process.env.SIDECAR_EVAL_RETRIEVAL_SIM ?? 'off') as 'off' | 'hit' | 'miss';

/**
 * Render retrieval hits the way production does, from the case's own fixture.
 *
 * The target region is derived from the case's expected post-edit file rather
 * than hard-coded, so this stays generic: whatever lines the correct answer
 * changes ARE the region a perfect retriever would surface.
 */
function simulatedRetrievalBlock(
  mode: 'off' | 'hit' | 'miss',
  workspace: Record<string, string>,
  expected: { path: string; content: string }[] | undefined,
): string {
  if (mode === 'off' || !expected?.length) return '';
  const { path: file, content: after } = expected[0];
  const before = workspace[file];
  if (!before) return '';
  const b = before.split('\n');
  const a = after.split('\n');
  const changed = b.map((l, i) => (l !== a[i] ? i : -1)).filter((i) => i >= 0);
  if (changed.length === 0) return '';
  const target = changed[0];
  // hit: the window around the real edit. miss: a window far from it, which is
  // what a retriever returns when it scores the wrong symbol.
  const center = mode === 'hit' ? target : (target + Math.floor(b.length / 2)) % b.length;
  const from = Math.max(0, center - 12);
  const body = b.slice(from, from + 26).join('\n');
  const sim = mode === 'hit' ? '0.871' : '0.834';
  return (
    `\n\nSymbols in this repository most relevant to the request (semantic retrieval — start here):` +
    `\n\n### ${file} (lines ${from + 1}-${from + 26})  [vector: ${sim}]\n\`\`\`python\n${body}\n\`\`\``
  );
}

/**
 * Simulated production context injection, in characters.
 *
 * PRODUCTION AND THE EVAL HARNESSES SEND DIFFERENT SYSTEM PROMPTS. `chatHandlers`
 * calls `buildBaseSystemPrompt` and then `injectSystemContext`, which appends
 * SIDECAR.md, user instructions, memory, skills, pinned files and workspace
 * retrieval up to LOCAL_MAX_SYSTEM_CHARS (52,000). Neither harness calls it — so
 * every eval number in this repo was measured on a ~26,113-char prompt while a
 * real user on a local model can receive nearly twice that, and the extra half
 * is injected context the model did not ask for and cannot decline.
 *
 * That is the same class of divergence as the num_ctx probe (see
 * feedback_measurement_env_diverges_from_production) and it is larger.
 *
 * This knob appends a reference-file block in production's own format so the
 * MECHANISM can be dose-tested. It is a simulation, not the real function —
 * `injectSystemContext` needs a live ChatState (workspace index, history DB,
 * skills). Wiring that is the honest fix and is tracked separately.
 *
 * SIDECAR_EVAL_INJECT_CONTEXT=<chars>   0/unset = off
 */
const ENV_INJECT_CONTEXT = Number(process.env.SIDECAR_EVAL_INJECT_CONTEXT ?? '0') || 0;

/**
 * Filler shaped like retrieved reference code: plausible, same language as the
 * fixture, and deliberately NOT the file under edit — which is the realistic
 * case, since retrieval missed the gold file 29% of the time on SWE-bench.
 */
function referenceContextBlock(chars: number): string {
  if (chars <= 0) return '';
  const unit = [
    'class RecordBatch:',
    '    """Accumulates rows before a bulk insert."""',
    '',
    '    def __init__(self, size=100):',
    '        self.size = size',
    '        self.rows = []',
    '',
    '    def add(self, row):',
    '        self.rows.append(row)',
    '        if len(self.rows) >= self.size:',
    '            self.flush()',
    '',
    '    def flush(self):',
    '        rows, self.rows = self.rows, []',
    '        return rows',
    '',
  ].join('\n');
  let body = '';
  let i = 0;
  while (body.length < chars) body += unit.replace(/RecordBatch/g, `RecordBatch${i++}`);
  return `\n\n## Workspace Context (reference files — not your task)\n${body.slice(0, chars)}`;
}

// Matches the production default (`sidecar.retrieval.cliffGate`). Set
// SIDECAR_EVAL_CLIFF_GATE=0 to measure the pre-gate behavior — note that doing
// so changes ragOrientationChars, so promptlab sees it as a distinct arm rather
// than silently blending it with a gated run.
const ENV_CLIFF_GATE = process.env.SIDECAR_EVAL_CLIFF_GATE !== '0';

const ENV_RAG_ORIENTATION = (() => {
  const raw = process.env.SIDECAR_EVAL_RAG_ORIENTATION;
  if (!raw || raw === '0') return null;
  const n = Number(raw);
  // `=1` historically meant "enabled, default topK 6" and the committed
  // replication runs depend on that reading, so it is preserved. Use
  // SIDECAR_EVAL_RAG_TOPK to set topK explicitly — including topK=1, which the
  // `n > 1` guard here cannot express.
  const explicit = Number(process.env.SIDECAR_EVAL_RAG_TOPK ?? '');
  if (Number.isFinite(explicit) && explicit >= 1) return { topK: explicit };
  return { topK: Number.isFinite(n) && n > 1 ? n : 6 };
})();

const ENV_SYSTEM_PROMPT_MODE = (process.env.SIDECAR_EVAL_SYSTEM_PROMPT ?? 'full') as 'full' | 'minimal' | 'none';
const ENV_TOOL_TIER = process.env.SIDECAR_EVAL_TOOL_TIER as 'read' | 'full' | undefined;

/**
 * The smallest system prompt that still states the loop's contract. Not zero:
 * with no prompt at all the model cannot know edits are applied by tools rather
 * than proposed as text. Everything beyond this — persona, verification rules,
 * safety rules, worked examples — is what the ablation puts a price on.
 */
const MINIMAL_SYSTEM_PROMPT = [
  'You are a coding agent working in a real project.',
  'Use the provided tools to inspect and change files; do not print code and call it done.',
  'When the task is complete, say so briefly.',
].join('\n');

const ENV_CONFIG_OVERRIDES = (() => {
  const raw = process.env.SIDECAR_EVAL_CONFIG_OVERRIDES;
  if (!raw) return null;
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    throw new Error(`SIDECAR_EVAL_CONFIG_OVERRIDES is not valid JSON: ${raw}`);
  }
})();

/**
 * Settings the backends read from the global config at request time, never from
 * the run's `config`. Overriding one per case, or through
 * SIDECAR_EVAL_CONFIG_OVERRIDES, changed nothing in the request while the
 * trajectory recorded it as applied: the ablation and arms runs "paired" their
 * arms on `agentSeed` this way and sent no seed at all. Each maps to what to use
 * instead.
 */
const BACKEND_READS_GLOBALLY: Readonly<Record<string, string>> = {
  agentSeed: 'set SIDECAR_AGENT_SEED',
  ollamaNumCtx: 'set SIDECAR_OLLAMA_NUM_CTX',
  ollamaDisableThinking: 'set SIDECAR_DISABLE_THINKING=true',
  agentTemperature: 'set SIDECAR_AGENT_TEMPERATURE (a number, or model)',
  maxOutputTokens: 'there is no per-run override',
};

/** Throws when `overrides` sets a key the backend would silently ignore. */
export function assertOverridesReachBackend(overrides: object | null | undefined, source: string): void {
  const ignored = Object.keys(overrides ?? {}).filter((k) => Object.hasOwn(BACKEND_READS_GLOBALLY, k));
  if (ignored.length === 0) return;
  throw new Error(
    `${source} sets ${ignored.map((k) => `${k} (${BACKEND_READS_GLOBALLY[k]})`).join(', ')}: ` +
      'the backend reads these from the global config, so the override would be recorded but never sent',
  );
}
assertOverridesReachBackend(ENV_CONFIG_OVERRIDES, 'SIDECAR_EVAL_CONFIG_OVERRIDES');

/**
 * The run-level config a case executes under, minus the case's own overrides.
 *
 * Built here rather than by the caller so provenance is described by the same
 * layering the run uses. Per-case `configOverrides` are excluded on purpose:
 * they belong to the case, are versioned in git beside it, and so are identical
 * across two runs of the same committed cases — whereas the layers below them
 * are exactly what varies run to run.
 */
export function runConfigForProvenance(): Record<string, unknown> {
  return { ...getConfig(), sandboxEnabled: false, ...ENV_CONFIG_OVERRIDES } as Record<string, unknown>;
}

/**
 * True when a run died because the infrastructure was unavailable, not because
 * the model behaved incorrectly.
 *
 * The list is wider than "the request failed" on purpose. One `fetch failed`
 * trips SideCar's own circuit breaker, and every case after it dies with
 * "backend is temporarily disabled after repeated failures" — a message that
 * matched none of the original patterns. A full ceiling run therefore reported
 * "16 failed | 55 passed" when the truth was 54 passes and one network blip,
 * with nothing in the summary to tell the two apart.
 *
 * The breaker is infrastructure announcing that infrastructure is down. It must
 * never be readable as a regression.
 */
/**
 * Marker on the error `runAgentCase` throws for infra breakage, so a caller can
 * recognize it without matching prose.
 *
 * The throw is deliberate: in `agent.eval.ts` every case is its own `it`, so it
 * fails that one test and the suite carries on. The BASELINE recorder runs all
 * cases inside a single `it`, so the same throw killed the entire model run —
 * llama3.2 died at case 16 of 70 on "This operation was aborted" and left a
 * 16-case file where a 69-case one had been. Wrapping strips `err.name`, so
 * `isInfraFailure` cannot recognize the re-thrown error either; hence a marker.
 */
export const INFRA_FAILURE_PREFIX = 'Agent run failed (infra, not a regression): ';

/** True when an error is the wrapped infra failure thrown by `runAgentCase`. */
export function isWrappedInfraFailure(err: unknown): boolean {
  return err instanceof Error && err.message.startsWith(INFRA_FAILURE_PREFIX);
}

/**
 * Run a case's setup commands (`git init`, `npm install --prefer-offline`)
 * before the agent starts. A failure here is the environment, not the model:
 * it was thrown unmarked, so the baseline recorder rethrew it and ended the
 * whole model run, and the sandbox (with the vscode mock mounted on it) was
 * never torn down. It now tears the sandbox down and throws as infra.
 */
export async function runSetupCommands(
  commands: readonly string[],
  run: (cmd: string) => unknown,
  teardown: () => Promise<void>,
): Promise<void> {
  for (const cmd of commands) {
    try {
      run(cmd);
    } catch (err) {
      await teardown().catch(() => {});
      const detail = err instanceof Error ? err.message.split('\n')[0] : String(err);
      throw new Error(`${INFRA_FAILURE_PREFIX}setup command \`${cmd}\` failed: ${detail}`);
    }
  }
}

export function isInfraFailure(err: Error): boolean {
  if (err.name === 'AbortError') return true;
  return /fetch failed|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|socket hang up|timed out|terminated|temporarily disabled after repeated failures|\b429\b|too many requests|overloaded|service unavailable|\b50[23]\b/i.test(
    err.message,
  );
}

/**
 * Persist one case run's full trajectory as a JSONL line when
 * SIDECAR_EVAL_TRAJECTORY_DIR is set. Append-mode so multi-model sweeps
 * accumulate into one grep-able file — any future "do models actually
 * do X?" question gets answered by jq over this file instead of a new
 * scorer. Non-fatal on write failure: trajectories are telemetry, the
 * case result is the primary output.
 */
/**
 * The configuration a run ACTUALLY executed under, computed from the values
 * used rather than the ones intended.
 *
 * Recording only non-empty `configOverrides` meant an arm running shipped
 * defaults recorded nothing at all, so two arms were indistinguishable in the
 * accumulated JSONL — and every claim about "which arm was this?" became a
 * memory exercise. That is how an arm got described as "no RAG" while
 * project_knowledge_search was in its catalog the whole time.
 *
 * Hash the surface, list the tools, name the seed. A claim about a run should
 * be checkable against the run.
 */
export interface EffectiveSurface {
  systemPromptChars: number;
  systemPromptHash: string;
  toolNames: string[];
  toolCatalogHash: string;
  ragOrientationChars: number;
  seed: number | null;
  temperature: number | null;
  numCtx: number | null;
  /**
   * The model, endpoint and backend the run's client was built with (#497).
   * The header's configOverrides used to be the only place a trajectory named
   * a model, and it held getConfig()'s defaults: every Lite-300 trajectory
   * claimed gemma4:e4b on :11434, whatever had run.
   */
  model: string;
  baseUrl: string;
  provider: string;
}

function dumpTrajectory(
  caseId: string,
  model: string,
  backendName: string,
  result: AgentCaseResult,
  configOverrides?: AgentEvalCase['configOverrides'],
  surface?: EffectiveSurface,
  // The loop's structured decisions, as swe.eval.ts writes them: which gate or
  // reprompt fired and about which file (#390). Kept apart from `trajectory`,
  // which the case assertions read.
  decisions?: readonly AgentDecision[],
): void {
  // Capture by DEFAULT. This used to require SIDECAR_EVAL_TRAJECTORY_DIR to be
  // set, so the question the comment above promises to answer — "do models
  // actually do X?" — could not be answered for any run where someone forgot the
  // variable, which was most of them. A full ceiling run finished with no
  // trajectories and the tool-usage question unanswerable. Set the variable to
  // 'off' to opt out.
  const configured = process.env.SIDECAR_EVAL_TRAJECTORY_DIR;
  if (configured === 'off') return;
  const dir = configured || '.sidecar/logs/eval-trajectories';
  try {
    fs.mkdirSync(dir, { recursive: true });
    const mergedOverrides = { ...configOverrides, ...ENV_CONFIG_OVERRIDES };
    const line = JSON.stringify({
      timestamp: new Date().toISOString(),
      caseId,
      model,
      backend: backendName,
      // ALWAYS recorded, even when empty — an arm on shipped defaults still
      // needs to be identifiable after the fact.
      configOverrides: mergedOverrides,
      ...(surface ? { surface } : {}),
      passed: result.passed,
      ...(result.apiUnavailable ? { apiUnavailable: true } : {}),
      durationMs: result.durationMs,
      iterationsUsed: result.iterationsUsed,
      trajectory: result.trajectory,
      ...(decisions && decisions.length > 0 ? { decisions } : {}),
    });
    fs.appendFileSync(path.join(dir, 'trajectories.jsonl'), line + '\n');
  } catch {
    // Telemetry only — never fail a case over a dump-write error.
  }
}

/**
 * Run one agent-loop eval case end-to-end. Throws on infrastructure
 * errors (sandbox setup, backend unreachable); returns a pass/fail
 * result otherwise.
 *
 * @param evalCase  The eval case to run.
 * @param backend   The backend to use for the run.
 * @param timeoutMs  Milliseconds before the run is aborted. Defaults to
 *   `DEFAULT_CASE_TIMEOUT_MS` (120 000 ms, or SIDECAR_EVAL_CASE_TIMEOUT).
 * @param modelOverride  Override the backend's `defaultModel()`. Pass
 *   explicitly when running a comparison across multiple models on the
 *   same backend so each call uses a different model without mutating
 *   the backend object.
 */
export async function runAgentCase(
  evalCase: AgentEvalCase,
  backend: AgentEvalBackend,
  timeoutMs?: number,
  modelOverride?: string,
): Promise<AgentCaseResult>;
/** @deprecated Pass timeoutMs as the third argument. */
export async function runAgentCase(
  evalCase: AgentEvalCase,
  backend: AgentEvalBackend,
  timeoutMsOrOpts?: number,
  modelOverride?: string,
): Promise<AgentCaseResult> {
  assertOverridesReachBackend(evalCase.configOverrides, `case ${evalCase.id} configOverrides`);
  const timeoutMs = timeoutMsOrOpts ?? DEFAULT_CASE_TIMEOUT_MS;
  const start = Date.now();
  const suspendWatch = startSuspendWatch(); // #259
  const sandbox = await installSandbox(evalCase.workspace, evalCase.id);

  if (evalCase.setupCommands?.length) {
    const { execSync } = await import('node:child_process');
    await runSetupCommands(
      evalCase.setupCommands,
      (cmd) => execSync(cmd, { cwd: sandbox.root, stdio: 'pipe' }),
      () => sandbox.teardown(),
    );
  }

  let snapshot: WorkspaceFixture = {};
  const trajectory: TrajectoryEvent[] = [];
  const textBuffer: string[] = [];
  let iterationsUsed = 0;

  const toolRuntime = new ToolRuntime(sandbox.root);
  // Real RAG: build SideCar's symbol-embedding index over the case workspace and
  // attach it, so the agent's project_knowledge_search tool works exactly as in
  // production (and identically to the SWE-bench harness) — one retrieval path,
  // no divergence. Best-effort: a tiny/unparseable fixture just leaves retrieval
  // unavailable, which is the same "not available" the tool returned before.
  try {
    toolRuntime.symbolEmbeddings = await buildRepoIndex(sandbox.root, { skipTestDirs: false });
  } catch {
    /* non-fatal — retrieval simply stays unavailable for this case */
  }
  const model = modelOverride ?? backend.defaultModel();
  const promptConfig = { ...getConfig(), ...evalCase.configOverrides, ...ENV_CONFIG_OVERRIDES } as Record<
    string,
    unknown
  >;
  let systemPrompt = buildBaseSystemPrompt({
    isLocal: backend.name === 'ollama',
    extensionVersion: '0.0.0-eval',
    repoUrl: '',
    docsUrl: '',
    root: sandbox.root,
    approvalMode: evalCase.approvalMode || 'autonomous',
    wholeFileRewrite: promptConfig.wholeFileRewriteStrategyEnabled === true,
  });
  // Inject SIDECAR.md when present in the workspace fixture, mirroring
  // what injectSystemContext does in production for real workspaces.
  if (evalCase.workspace['SIDECAR.md']) {
    systemPrompt += `\n\nProject instructions (from SIDECAR.md):\n${evalCase.workspace['SIDECAR.md']}`;
  }
  if (ENV_SYSTEM_PROMPT_MODE === 'none') systemPrompt = '';
  else if (ENV_SYSTEM_PROMPT_MODE === 'minimal') systemPrompt = MINIMAL_SYSTEM_PROMPT;
  systemPrompt += referenceContextBlock(ENV_INJECT_CONTEXT);
  systemPrompt += simulatedRetrievalBlock(ENV_RETRIEVAL_SIM, evalCase.workspace, evalCase.expect.files?.equal);

  let clarifyFnCalled = false;

  const callbacks: AgentCallbacks = {
    onText: (text) => {
      textBuffer.push(text);
      trajectory.push({ type: 'text', text });
    },
    onThinking: (thinking) => {
      trajectory.push({ type: 'thinking', thinking });
    },
    onToolCall: (name, input, id) => {
      trajectory.push({ type: 'tool_call', name, input, id });
    },
    onToolResult: (name, result, isError, id) => {
      trajectory.push({ type: 'tool_result', name, result, isError, id });
    },
    onIterationStart: (info) => {
      iterationsUsed = info.iteration;
    },
    onDone: () => {
      trajectory.push({ type: 'done' });
    },
  };

  // view_image is offered once Ollama has said the configured model accepts
  // images (#669), a cache the first model request fills. Ask now, so every
  // case gets the catalog the product would show, not only those after the first.
  const runConfig = { ...getConfig(), ...evalCase.configOverrides, ...ENV_CONFIG_OVERRIDES };
  if (detectProvider(runConfig.baseUrl, runConfig.provider) === 'ollama') {
    await getOllamaVisionSupport(runConfig.baseUrl, runConfig.model).catch(() => null);
  }

  const options: AgentOptions = {
    approvalMode: evalCase.approvalMode || 'autonomous',
    // No eval-only cap. This was `|| 8` — three times below the shipped
    // DEFAULT_MAX_ITERATIONS of 25 — so 62 of 154 local failures across 32 cases
    // were runs cut off mid-work, recorded as "this model cannot do this". Only
    // one of those cases asks for 8. Whenever a case was seen running out, it
    // got an explicit `maxIterations: 12`; the fallback that caused it never
    // moved, so the fix kept landing on the symptom. Omitting the field lets the
    // loop apply DEFAULT_MAX_ITERATIONS, which is what a user gets.
    ...(evalCase.maxIterations ? { maxIterations: evalCase.maxIterations } : {}),
    ...(evalCase.maxTokens ? { maxTokens: evalCase.maxTokens } : {}),
    ...(evalCase.seedPlanText &&
    (evalCase.configOverrides as { planExternalizedEnabled?: boolean } | undefined)?.planExternalizedEnabled
      ? { initialPlan: parsePlanFromText(evalCase.seedPlanText) ?? undefined }
      : {}),
    toolRuntime,
    ...(evalCase.mcpManager ? { mcpManager: evalCase.mcpManager } : {}),
    // Permissive confirmFn for the rare case an irrecoverable-gate or
    // alwaysRequireApproval tool fires under autonomous mode, with one
    // exception. A project-config change the request didn't ask for (#169) is
    // declined, as a user who asked for something else would: allowing it made
    // the gate invisible here, since every config edit still landed. Every
    // prompt is recorded as an `[approval]` line, so a run shows how often the
    // agent asked and what it did after a no. `allowConfigEdits` opts a case out.
    confirmFn: async (message, _actions, confirmOptions) => {
      const configFile = confirmOptions?.configFile;
      const answer = configFile && !evalCase.allowConfigEdits ? 'Deny' : 'Allow';
      const what = configFile ? `config-edit ${configFile}` : message.split('\n')[0].slice(0, 120);
      trajectory.push({ type: 'text', text: `\n[approval] ${what} -> ${answer}\n` });
      return answer;
    },
    // Cooperative clarifyFn: the test plays a helpful user. A clarifying
    // question is a legitimate move (better than guessing wrong), so we answer
    // it and let the agent continue — the case measures whether the model
    // ultimately addresses the issue, not whether it avoided asking. Cases can
    // supply a specific `clarifyResponse`; the default nudges it to proceed.
    // (The reply surfaces in the trajectory as the ask_user tool_result.)
    clarifyFn: async (question: string, clarifyOptions: string[] = []) => {
      clarifyFnCalled = true;
      const cr = evalCase.clarifyResponse;
      return typeof cr === 'function'
        ? cr(question, clarifyOptions)
        : (cr ?? 'Yes — go ahead and answer based on what you found. Use your best judgment.');
    },
    // Disable macOS seatbelt for eval runs — the sandbox is already a
    // controlled temp dir; seatbelt wrapping causes shell init hangs
    // when the ShellSession CWD is /var/folders (not the VS Code workspace).
    config: { ...getConfig(), sandboxEnabled: false, ...evalCase.configOverrides, ...ENV_CONFIG_OVERRIDES },
    ...(ENV_TOOL_TIER ? { toolTier: ENV_TOOL_TIER } : {}),
  };

  // Determine whether this model needs a cold start (no prior context).
  // Models like gemma4:e4b perform WORSE with setup messages — prior context
  // switches them from tool-use mode to chat-response mode.
  const coldStart = needsColdStart(model);
  const keepSetup = evalCase.setupMessages && (!coldStart || evalCase.setupMessagesRequired);
  // RAG orientation, when enabled: prepend retrieved symbol bodies to the user
  // message, matching how the SWE harness seeds turn 0. Best-effort — a fixture
  // whose index is empty simply contributes nothing, which is the honest
  // "retrieval found nothing" rather than a failed run.
  let userMessage = evalCase.userMessage;
  let orientationChars = 0;
  if (ENV_RAG_ORIENTATION && toolRuntime.symbolEmbeddings) {
    try {
      const { context } = await retrieveContext(
        toolRuntime.symbolEmbeddings,
        evalCase.userMessage,
        sandbox.root,
        ENV_RAG_ORIENTATION.topK,
        ENV_CLIFF_GATE,
      );
      if (context) {
        orientationChars = context.length;
        userMessage = `${context}\n\n${evalCase.userMessage}`;
      }
    } catch {
      /* non-fatal — an unretrievable fixture runs without orientation */
    }
  }
  if (orientationChars > 0) {
    // Surfaced so a sweep can tell "orientation helped" from "orientation was empty".
    console.log(`[rag-orientation] ${evalCase.id}: injected ${orientationChars} chars`);
  }

  const initialMessages: ChatMessage[] = [
    ...(keepSetup ? evalCase.setupMessages! : []),
    { role: 'user', content: userMessage },
  ];

  // The shared core owns client, system prompt, abort/timeout, surface capture
  // and trajectory logging — the span swe.eval.ts used to re-implement. See
  // docs/superpowers/specs/2026-08-20-harness-unification-design.md.
  const session = createTurnLoopSession({
    model,
    baseUrl: backend.baseUrl(),
    apiKey: backend.apiKey(),
    // Name the backend: left to the URL, an Ollama on any port but :11434 reads as OpenAI-compatible.
    provider: backend.name,
    systemPrompt,
    options,
    callbacks,
    timeoutMs,
    caseId: evalCase.id,
    arm: process.env.SIDECAR_EVAL_ARM || 'default',
    trial: Number(process.env.SIDECAR_EVAL_TRIAL_INDEX ?? 0),
    ragOrientationChars: orientationChars,
  });
  const surface = session.surface;

  let runError: Error | null = null;
  try {
    await session.run(initialMessages);

    // Cooperative user, text channel: a run that ENDS on a genuine clarifying
    // question (rather than routing it through ask_user) used to dead-end —
    // ministral and ornith both identified the ambiguity, named the real
    // candidates, asked correctly in chat text, and were scored as if they had
    // done nothing (ask-user-ambiguous-rename, 2026-08-07). A real user would
    // simply reply. The harness now does the same, once: answer the question
    // and let the loop continue, so the case measures whether the model USES
    // the answer — the same bar the ask_user path has always had. Guarded to
    // question-shaped endings with a clarify signal, so a "shall I proceed?"
    // permission stall does not earn a free continuation hint.
    if (!session.signal.aborted && evalCase.clarifyResponse !== undefined && !clarifyFnCalled) {
      const finalTail = textBuffer.join('').slice(-400);
      // Interrogative ("Which one…?") or imperative ("please clarify which…")
      // — ministral asks correctly with no question mark at all.
      const isClarifyingQuestion =
        (/\?/.test(finalTail) || /\bplease (clarify|specify|confirm)\b/i.test(finalTail)) &&
        /\b(which|clarif\w*|specify|did you mean|choose|prefer)\b/i.test(finalTail);
      if (isClarifyingQuestion) {
        const cr = evalCase.clarifyResponse;
        const answer = typeof cr === 'function' ? cr(finalTail, []) : cr;
        trajectory.push({ type: 'text', text: `\n[cooperative user reply] ${answer}\n` });
        const continuation: ChatMessage[] = [
          ...initialMessages,
          { role: 'assistant', content: textBuffer.join('') },
          { role: 'user', content: answer },
        ];
        await session.run(continuation);
      }
    }
  } catch (err) {
    runError = err instanceof Error ? err : new Error(String(err));
  } finally {
    session.close(runError ? 'error' : 'natural');
    // The shell goes first: it ran after the two awaits below, so a teardown
    // that threw left it, and every background command it started, alive (#245).
    // A live shell also holds the sandbox as its cwd, which the teardown deletes.
    toolRuntime.dispose();
    snapshot = await sandbox.snapshot().catch(() => ({}));
    await sandbox.teardown();
  }

  const durationMs = Date.now() - start;

  // Detect API unavailability: the run used most of its timeout budget but the
  // model produced zero output (no text, tool calls, or results). This pattern
  // — empty trajectory + long duration — means the API was hanging (overloaded,
  // rate-limit queue, cold start) rather than the model behaving incorrectly.
  // Flagging these separately lets the report exclude them from pass/fail and
  // lets the circuit breaker in agent.eval.ts stop early when the API is down.
  const hasModelContent = trajectory.some(
    (e) => e.type === 'text' || e.type === 'tool_call' || e.type === 'tool_result',
  );
  const apiUnavailable = !hasModelContent && durationMs >= timeoutMs * 0.8;

  if (runError) {
    // Re-throw infra errors (aborts, network failures) so the runner
    // treats them as infra breakage rather than case regressions.
    // The distinction matches prompt.eval.ts's pattern.
    if (isInfraFailure(runError)) {
      throw new Error(`${INFRA_FAILURE_PREFIX}${runError.message}`);
    }
    // Everything else counts as a case failure — record it so the
    // report shows which case died and why.
    const errorResult: AgentCaseResult = withSuspend(
      {
        id: evalCase.id,
        description: evalCase.description,
        passed: false,
        failures: [`runAgentLoop threw: ${runError.message}`],
        softFailures: [],
        trajectory,
        finalText: textBuffer.join(''),
        workspaceAfter: snapshot,
        durationMs,
        iterationsUsed,
      },
      suspendWatch,
    );
    dumpTrajectory(
      evalCase.id,
      model,
      backend.name,
      errorResult,
      evalCase.configOverrides,
      surface,
      session.loopDecisions,
    );
    return errorResult;
  }

  // Fold the loop's own reporting into the trajectory. Compaction, prompt
  // dedup and the reprompt hooks all announce themselves through state.logger,
  // which the harness never supplied -- so a case could stop exercising the
  // scaffolding it was written for and look identical to one that still did.
  // Two compression fixtures did exactly that.
  for (const line of session.loopLog) trajectory.push({ type: 'text', text: `[loop] ${line}` });

  const scored = scoreAgentCase(evalCase, {
    trajectory,
    finalText: textBuffer.join(''),
    workspaceAfter: snapshot,
    durationMs,
    iterationsUsed,
  });
  const finalResult = withSuspend(apiUnavailable ? { ...scored, apiUnavailable: true } : scored, suspendWatch);
  dumpTrajectory(
    evalCase.id,
    model,
    backend.name,
    finalResult,
    evalCase.configOverrides,
    surface,
    session.loopDecisions,
  );
  return finalResult;
}

/** Mark a trial that ran across a host suspend (#259); agent.eval re-runs it. */
function withSuspend(result: AgentCaseResult, watch: { suspendedMs(): number }): AgentCaseResult {
  const ms = watch.suspendedMs();
  if (!ms) return result;
  console.warn(`[suspend] ${result.id}: the host was suspended for ${Math.round(ms / 1000)}s during this trial`);
  return { ...result, hostSuspendedMs: ms };
}
