// ---------------------------------------------------------------------------
// Terminal-Bench 4.1 — one task, run by SideCar's agent loop (#664).
//
// Harbor (bench/tb/sidecar_agent.py) starts this once per task, after the task
// container is up. The task's work directory is bind-mounted from the host:
// SideCar's file tools work on the host copy (SIDECAR_TB_HOST_ROOT), and every
// run_command goes into the container through the `bash` wrapper the agent puts
// on $SHELL. Grading is Harbor's, in a separate verifier container afterwards;
// this file never sees the tests. See bench/tb/README.md.
//
//   SIDECAR_TB_INSTRUCTION=/path/instruction.md SIDECAR_TB_HOST_ROOT=/host/app \
//   SIDECAR_TB_TASK_ROOT=/app SIDECAR_TB_MODEL=qwen3.5:9b SIDECAR_TB_OUT=/logs \
//   SHELL=/path/to/wrapper/bash npx vitest run --config vitest.eval.config.ts tests/llm-eval/tb.eval.ts
// ---------------------------------------------------------------------------

import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { disposeAllShellSessions } from '../../src/terminal/shellSession.js';
import { normalizeOllamaHost } from '../../src/ollama/hostUrl.js';
import type { ProviderSetting } from '../../src/ollama/client.js';
import type { AgentCallbacks, AgentOptions } from '../../src/agent/loop.js';
import type { ChatMessage } from '../../src/ollama/types.js';
import { ToolRuntime } from '../../src/agent/tools/runtime.js';
import { buildBaseSystemPrompt } from '../../src/webview/handlers/basePrompt.js';
import { getConfig } from '../../src/config/settings.js';
import { getToolDefinitionsForTier, findTool } from '../../src/agent/tools.js';
import { historyTokenBudget } from '../../src/config/tokenEstimation.js';
import { SCAFFOLD_VERSION } from '../../src/agent/scaffoldVersion.js';
import { summarizeDecisions } from '../../src/agent/decisions.js';
import { createTurnLoopSession } from './agentTurnLoop.js';
import { mountWorkspaceRoot } from './workspaceSandbox.js';
import { armConfigOverrides } from '../../bench/swe/arms.js';
import { resolveIterationCeiling } from '../../bench/swe/iterationCeiling.js';
import { parseToolBudgets, withToolBudgets } from '../../bench/swe/toolBudgets.js';
import { contextTokensFor } from '../../bench/swe/contextTokens.js';
import { offeredToolFinder, SWE_EXCLUDED_TOOLS } from '../../bench/swe/toolCatalog.js';
import { getOllamaVisionSupport } from '../../src/ollama/ollamaBackend.js';
import { emptyTotals, addUsage } from '../../bench/swe/runCost.js';
import { sweTerminationBucket } from '../../bench/swe/termination.js';
import { pathMappedTools, toTaskText, type PathMap } from '../../bench/tb/pathMap.js';

const INSTRUCTION = process.env.SIDECAR_TB_INSTRUCTION;
const HOST_ROOT = process.env.SIDECAR_TB_HOST_ROOT || '';
const TASK_ROOT = process.env.SIDECAR_TB_TASK_ROOT || '/app';
const TASK = process.env.SIDECAR_TB_TASK || 'task';
const MODEL = process.env.SIDECAR_TB_MODEL || 'qwen3.5:9b';
const PROVIDER = (process.env.SIDECAR_TB_PROVIDER || 'ollama') as ProviderSetting;
const HOST = normalizeOllamaHost(process.env.OLLAMA_HOST || '') || 'http://localhost:11434';
const OUT = process.env.SIDECAR_TB_OUT || path.join(HOST_ROOT, '..', 'sidecar-logs');
/** The agent's own cap. Harbor's timeout is the backstop, set a little higher by the queue. */
/** The SWE exclusions, except view_image: Terminal-Bench tasks come with images (#669). */
const TB_EXCLUDED_TOOLS: ReadonlySet<string> = new Set(
  [...SWE_EXCLUDED_TOOLS.keys()].filter((n) => n !== 'view_image'),
);

const TIMEOUT_MS = parseInt(process.env.SIDECAR_TB_TIMEOUT_MS ?? String(40 * 60_000), 10);
/** Per-tool call limits, `tool=N,tool=N`, on top of the product's (e.g. run_command=100). Recorded in summary.json. */
const TOOL_BUDGETS = parseToolBudgets(process.env.SIDECAR_TB_TOOL_BUDGETS);
const CONTEXT_TOKENS = contextTokensFor(process.env.SIDECAR_TB_CONTEXT_TOKENS, PROVIDER, MODEL);
if (CONTEXT_TOKENS !== null) process.env.SIDECAR_OLLAMA_NUM_CTX = String(CONTEXT_TOKENS);
// #672: keep Ollama's raw output for thinking-only turns in this job's log
// folder. Needs the backend capture from #682; without it nothing is written.
if (process.env.SIDECAR_TB_RAW_CAPTURE === 'true') {
  process.env.SIDECAR_OLLAMA_RAW_CAPTURE_DIR = path.join(OUT, 'ollama-raw');
}

/**
 * The per-turn `STOP` line (#672): the stop reason and Ollama's `done_reason`.
 * Spread into the callbacks rather than written inline so this compiles before
 * #682 adds `onTurnStop`; until then the loop never calls it.
 */
function turnStopLog(traj: (line: string) => void): object {
  return {
    onTurnStop: ({ stopReason, providerStopReason }: { stopReason: string; providerStopReason?: string }) =>
      traj(
        `  STOP reason=${stopReason}${providerStopReason !== undefined ? ` done_reason=${providerStopReason}` : ''}`,
      ),
  };
}

/** The note above the task text: where the files are and where commands run. */
export function taskPrompt(instruction: string, taskRoot: string): string {
  return (
    `You are working in a Linux container. The task's files are in ${taskRoot}, ` +
    `and every command you run executes inside the container, starting in ${taskRoot}.\n\n` +
    instruction.trim()
  );
}

describe.skipIf(!INSTRUCTION)('Terminal-Bench — one task', () => {
  it(
    TASK,
    async () => {
      expect(HOST_ROOT, 'SIDECAR_TB_HOST_ROOT must name the mounted work directory').not.toBe('');
      expect(fs.existsSync(HOST_ROOT), `${HOST_ROOT} does not exist`).toBe(true);
      expect(process.env.SHELL ?? '', 'SHELL must be the container wrapper, named bash').toMatch(/(^|\/)bash$/);
      fs.mkdirSync(OUT, { recursive: true });

      const instruction = fs.readFileSync(INSTRUCTION!, 'utf8');
      const map: PathMap = { hostRoot: HOST_ROOT, taskRoot: TASK_ROOT };
      const restoreMock = mountWorkspaceRoot(HOST_ROOT);
      const toolRuntime = new ToolRuntime(HOST_ROOT, process.env as Record<string, string>);
      // The host copy's folder isn't named like the task root (`root` vs `/app`),
      // so name the workspace as the model sees it: a relative `app/x` then gets
      // #670's refusal instead of landing at /app/app/x.
      toolRuntime.workspaceName = path.posix.basename(TASK_ROOT) || undefined;
      const started = Date.now();
      const tokens = emptyTotals();
      let toolCalls = 0;
      let turns = 0;
      let peakInputTokens = 0;
      let termination: string | null = null;
      let failure: string | null = null;
      let endedOnPromotedThinking = false;
      const trajPath = path.join(OUT, 'trajectory.log');
      fs.writeFileSync(trajPath, '');
      const traj = (line: string): void => {
        try {
          fs.appendFileSync(trajPath, `[+${Date.now() - started}ms] ${line}\n`);
        } catch {
          /* best-effort */
        }
      };
      traj(`WORKSPACE name=${toolRuntime.workspaceName ?? '(host folder)'} root=${TASK_ROOT}`);
      let textBuf = '';
      const flushText = (): void => {
        const t = textBuf.replace(/\s+/g, ' ').trim();
        if (t) traj(`  text: ${t.slice(0, 300)}`);
        textBuf = '';
      };

      const config = {
        ...getConfig(),
        // The run's model, so the catalog's vision check (#669) asks about the
        // model that runs, not the settings default. Only the editor-model split
        // reads config.model in the loop, and it is off.
        model: MODEL,
        sandboxEnabled: false,
        ...armConfigOverrides('scaffold-on'),
        ...(TOOL_BUDGETS
          ? { scaffoldingOverrides: withToolBudgets(getConfig().scaffoldingOverrides, TOOL_BUDGETS)! }
          : {}),
      };
      const maxIterations = resolveIterationCeiling(
        MODEL,
        process.env.SIDECAR_TB_MAX_ITERS,
        config.scaffoldingOverrides,
      ).maxIterations;
      const systemPrompt = buildBaseSystemPrompt({
        isLocal: true,
        extensionVersion: '0.0.0-bench',
        repoUrl: '',
        docsUrl: '',
        root: TASK_ROOT,
        approvalMode: 'autonomous',
        offersTool: (name) => !TB_EXCLUDED_TOOLS.has(name),
      });
      // view_image is offered once Ollama has said the model accepts images
      // (#669), from a cache the first model request would fill. Ask now, so
      // the catalog is the same on every task.
      if (PROVIDER === 'ollama') {
        const vision = await getOllamaVisionSupport(config.baseUrl, MODEL).catch(() => null);
        traj(`VISION model=${MODEL} acceptsImages=${vision}`);
      }
      // The SWE catalog minus its exclusions (run_tests picks a runner for a
      // repo that isn't one here, web_search; reasons in bench/swe/toolCatalog.ts),
      // except view_image: Terminal-Bench tasks do come with images.
      const toolCatalog = getToolDefinitionsForTier('full', undefined, config).filter(
        (t) => !TB_EXCLUDED_TOOLS.has(t.name),
      );
      const findOffered = offeredToolFinder(toolCatalog, (name) => findTool(name, undefined, config));
      const extraTools = pathMappedTools(
        [],
        toolCatalog.map((t) => t.name),
        findOffered,
        map,
      );

      const callbacks: AgentCallbacks = {
        onText: (t) => {
          textBuf += t;
        },
        onToolCall: (name, input) => {
          flushText();
          toolCalls += 1;
          const arg = (input.path || input.pattern || input.query || input.command || '') as string;
          traj(`TOOL ${name}${arg ? ` ${String(arg).slice(0, 160)}` : ''}`);
        },
        onToolResult: (name, result, isError) => {
          const snip = result.replace(/\s+/g, ' ').trim().slice(0, 300);
          traj(`  → ${name} ${isError ? 'ERROR' : 'ok'} (${result.length}b)${snip ? `: ${snip}` : ''}`);
        },
        onUsage: (usage) => {
          if (usage.inputTokens > peakInputTokens) peakInputTokens = usage.inputTokens;
          addUsage(tokens, usage);
          traj(`  CONTEXT in=${usage.inputTokens}tok out=${usage.outputTokens}tok`);
        },
        ...turnStopLog(traj),
        onIterationStart: (info) => {
          turns = info.iteration;
        },
        onOutcome: (bucket, meta) => {
          flushText();
          termination = sweTerminationBucket(bucket, meta?.aborted);
          endedOnPromotedThinking = meta?.endedOnPromotedThinking === true;
          traj(
            `TERMINATION: ${termination ?? 'natural'} turns=${turns}${endedOnPromotedThinking ? ' promotedThinking=1' : ''}`,
          );
        },
        onDone: () => flushText(),
      };

      const options: AgentOptions = {
        approvalMode: 'autonomous',
        maxIterations,
        ...(CONTEXT_TOKENS !== null
          ? { maxTokens: historyTokenBudget(CONTEXT_TOKENS, config.agentMaxTokens, systemPrompt).history }
          : {}),
        toolRuntime,
        cwdOverride: HOST_ROOT,
        scratchCleanupOnAbort: true,
        fileReferenceText: instruction,
        confirmFn: async () => 'Allow',
        config,
        toolOverride: toolCatalog,
        extraTools,
      };

      const userMsg = taskPrompt(instruction, TASK_ROOT);
      const messages: ChatMessage[] = [{ role: 'user', content: userMsg }];
      traj(`INIT model=${MODEL} system=${systemPrompt.length}c user=${userMsg.length}c root=${TASK_ROOT}`);
      traj(`TOOLS ${toolCatalog.length}: ${toolCatalog.map((t) => t.name).join(' ')}`);
      const session = createTurnLoopSession({
        model: MODEL,
        baseUrl: HOST,
        apiKey: process.env.SIDECAR_TB_API_KEY || 'ollama',
        provider: PROVIDER,
        systemPrompt,
        options,
        callbacks,
        timeoutMs: TIMEOUT_MS,
        caseId: TASK,
        arm: 'tb',
        trial: 0,
        ragOrientationChars: 0,
        logDir: OUT,
      });
      const provider = session.provider;
      let durationMs = 0;
      try {
        await session.run(messages);
      } catch (err) {
        failure = toTaskText((err as Error).message ?? String(err), map);
        traj(`ERROR ${failure}`);
      } finally {
        for (const line of session.loopLog) traj(`loop ${line}`);
        durationMs = session.close(termination ?? 'natural').durationMs;
        toolRuntime.dispose();
        disposeAllShellSessions();
        restoreMock();
      }

      const summary = {
        task: TASK,
        model: MODEL,
        provider,
        scaffoldVersion: SCAFFOLD_VERSION,
        thinking: {
          effort: config.thinkingEffort,
          disabled: config.ollamaDisableThinking,
        },
        durationMs,
        timeoutMs: TIMEOUT_MS,
        maxIterations,
        toolBudgets: TOOL_BUDGETS ?? null,
        termination,
        endedOnPromotedThinking,
        failure,
        toolCalls,
        turns,
        peakInputTokens,
        tokens,
        decisionCounts: summarizeDecisions(session.loopDecisions),
      };
      fs.writeFileSync(path.join(OUT, 'summary.json'), JSON.stringify(summary, null, 2));
      console.log(
        `[tb] ${TASK}: ${termination ?? 'natural'} after ${Math.round(durationMs / 1000)}s, ${toolCalls} tool calls`,
      );
    },
    TIMEOUT_MS + 5 * 60_000,
  );
});
