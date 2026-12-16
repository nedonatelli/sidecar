import { describe, it, afterEach } from 'vitest';
import * as path from 'path';
import * as fs from 'fs';
import { runAgentCase, pickAgentBackend } from './agentHarness.js';
import { agentScoreCounts, renderAgentReport } from './agentScorers.js';
import { renderReliabilityReport, type ReliabilityRow } from './reliabilityMetrics.js';
import type { AgentCaseResult } from './agentTypes.js';
import { HistoryDb } from '../../src/agent/history/historyDb.js';
import { appendFailure, writeHeader, writeSummary } from './evalReporter.js';
import { ALL_AGENT_CASES } from './allCases.js';
import { disposeAllShellSessions } from '../../src/terminal/shellSession.js';

// Write results to .sidecar/history.db when the workspace has one.
// Silently skips when the path can't be resolved (CI without a workspace).
function tryWriteResult(result: AgentCaseResult, model: string, tags: string[]): void {
  try {
    const dbPath = path.join(process.cwd(), '.sidecar', 'history.db');
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    const db = new HistoryDb(dbPath);
    db.insertEvalRun({
      timestamp: Date.now(),
      model,
      caseId: result.id,
      passed: result.passed,
      durationMs: result.durationMs,
      iterationsUsed: result.iterationsUsed,
      failures: result.failures,
      tags,
    });
    db.close();
  } catch {
    // Non-fatal — eval results are the primary output; DB write is bonus.
  }
}

const ALL_CASES = ALL_AGENT_CASES;

// When SIDECAR_EVAL_CASE is set, only register it() blocks for matching cases
// so a single targeted run completes in seconds instead of the full suite.
// Accepts comma-separated IDs or substrings: SIDECAR_EVAL_CASE=error-recovery,grep-regex
const CASE_FILTER = process.env.SIDECAR_EVAL_CASE?.split(',').map((s) => s.trim());

// When SIDECAR_EVAL_TAGS is set, only run cases that have ALL specified tags.
// Accepts comma-separated tags: SIDECAR_EVAL_TAGS=smoke  or  SIDECAR_EVAL_TAGS=regression,edit
// Use `npm run eval:smoke` for the curated 8-case fast path (~10 min vs ~2 hr full suite).
const TAG_FILTER = process.env.SIDECAR_EVAL_TAGS?.split(',').map((s) => s.trim());

// SIDECAR_EVAL_TRIALS=N runs each case N times and reports reliability
// (pass@1 / flakiness / PASS-FLAKY-FAIL) alongside pass rate. With trials
// enabled, a case only FAILS the vitest run when every trial fails — a
// mixed result is reported as flaky, not a regression, because for local
// models "solvable but unreliable" and "broken" need different responses.
// Default 1 preserves the classic single-shot semantics exactly.
const TRIALS = Math.max(1, parseInt(process.env.SIDECAR_EVAL_TRIALS ?? '1', 10) || 1);
/**
 * Base seed for reproducible-but-varied trials.
 *
 * A FIXED seed across trials is worse than none: identical input + identical
 * seed = identical output, so ten trials measure one sample and report it as
 * ten. The seed is therefore derived per trial (base + index) — every trial is
 * a different draw, and re-running the sweep reproduces all of them exactly.
 *
 * Unset leaves sampling unseeded, which is what produced 0/3 and 2/3 for the
 * SAME arm on the same case an hour apart at temperature 0.2.
 */
const SEED_BASE = process.env.SIDECAR_AGENT_SEED ? Number(process.env.SIDECAR_AGENT_SEED) : null;

/** How many times a timed-out (zero-output) trial is re-run before being excluded. */
const TIMEOUT_RETRIES = Math.max(0, parseInt(process.env.SIDECAR_EVAL_TIMEOUT_RETRIES ?? '1', 10) || 0);
/** Counted so the summary can report retries and exclusions instead of hiding them. */
let timeoutRetries = 0;

// ---------------------------------------------------------------------------
// Agent-loop eval runner.
//
// Companion to prompt.eval.ts. Where the prompt layer tests "does the
// model respect the system prompt", this layer tests "does the agent
// loop do the right thing when real tools are available": which tools
// does it pick, does it pass sensible arguments, does the post-run
// workspace look right.
//
// Skipped cleanly when no backend is available:
//
//   - Default backend is local Ollama. SideCarClient catches the
//     connection error if the daemon isn't running and the harness
//     re-throws it as an infra error, which vitest treats as a hard
//     failure. Contributors without Ollama should set
//     SIDECAR_EVAL_BACKEND=anthropic (with ANTHROPIC_API_KEY) or
//     =openai (with OPENAI_API_KEY) OR skip this file entirely by
//     running the prompt-only subset manually.
//
//   - For CI that can't reach any backend at all, the suite-level
//     skipIf drops to "no backend" mode which emits a single clear
//     "skipped" message instead of a wall of red.
//
// Why local Ollama by default: agent-loop cases burn real tokens on
// paid APIs — 3 cases × ~3 tool calls × a few K tokens each adds up
// fast. The whole point of having the eval is to run it often; making
// it free makes that possible.
//
// Run with: `npm run eval:llm` (uses vitest.eval.config.ts which
// includes everything under tests/llm-eval/**/*.eval.ts).
// ---------------------------------------------------------------------------

const backend = pickAgentBackend();

describe.skipIf(!backend)('llm-eval :: agent loop', () => {
  const allResults: AgentCaseResult[] = [];
  const reliabilityRows: ReliabilityRow[] = [];
  writeHeader('llm-eval :: agent loop');

  // Circuit breaker: if this many consecutive cases produce zero model output
  // (empty trajectory + near-timeout duration), the API is likely unavailable.
  // Skip remaining cases rather than burning 120 s × N on a dead endpoint.
  let consecutiveApiUnavailable = 0;
  const CIRCUIT_BREAKER_THRESHOLD = 3;

  // A case vitest abandons on its timeout never reaches the harness's own
  // dispose, and the exit-time kill never runs either: on Windows the worker
  // is terminated, not exited. Its shell and an `npx vitest --watch` it
  // started then outlived the run (#245). afterEach still runs on a timeout.
  afterEach(() => disposeAllShellSessions());

  const scheduledCases = ALL_CASES.filter(
    (c) =>
      (!CASE_FILTER || CASE_FILTER.some((f) => c.id.includes(f))) &&
      (!TAG_FILTER || TAG_FILTER.every((t) => c.tags.includes(t))),
  ).length;

  for (const evalCase of ALL_CASES) {
    if (CASE_FILTER && !CASE_FILTER.some((f) => evalCase.id.includes(f))) continue;
    if (TAG_FILTER && !TAG_FILTER.every((t) => evalCase.tags.includes(t))) continue;
    it(`${evalCase.id} — ${evalCase.description}`, async () => {
      const b = backend!;
      const trialResults: AgentCaseResult[] = [];

      for (let trial = 0; trial < TRIALS; trial++) {
        // Circuit breaker check — fire before spending another timeout budget.
        if (consecutiveApiUnavailable >= CIRCUIT_BREAKER_THRESHOLD) {
          const synthetic: AgentCaseResult = {
            id: evalCase.id,
            description: evalCase.description,
            passed: false,
            apiUnavailable: true,
            failures: [],
            softFailures: [],
            trajectory: [],
            finalText: '',
            workspaceAfter: {},
            durationMs: 0,
            iterationsUsed: 0,
          };
          allResults.push(synthetic);
          consecutiveApiUnavailable++;
          throw new Error(
            `[circuit-breaker] API appears unavailable — ${consecutiveApiUnavailable} consecutive cases produced zero model output. ` +
              `Check rate limits or network connectivity and re-run. ` +
              `Set SIDECAR_EVAL_CASE_TIMEOUT to a higher value if the model is slow to respond.`,
          );
        }

        // A timed-out trial is RE-RUN rather than silently dropped.
        //
        // `apiUnavailable` trials are excluded from the score, which quietly
        // shrinks the denominator — and it shrinks it most for the SLOWEST
        // configuration, because that is the one that hits the timeout. Observed
        // 2026-08-19: a full-scaffolding arm reported "7 / 8 passed" on a 3-case
        // x 3-trial run; the missing trial was a timeout on a config whose worst
        // case took 2,946s. The comparison arm ran all 9. Reporting 7/8 against
        // 2/9 flattered the arm that could not finish.
        //
        // Retry first (a genuine blip deserves another go); if it still cannot
        // produce output, leave it apiUnavailable so the circuit breaker can
        // still catch a dead endpoint — but the report names the exclusion
        // instead of hiding it.
        // Per-trial seed: reproducible across sweeps, varied within one.
        if (SEED_BASE !== null) process.env.SIDECAR_AGENT_SEED = String(SEED_BASE + trial);
        let trialResult: AgentCaseResult;
        let attempt = 0;
        for (;;) {
          try {
            trialResult = await runAgentCase(evalCase, b);
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            throw new Error(`Agent case "${evalCase.id}" infra-failed: ${msg}`);
          }
          // A trial that ran across a host suspend is re-run the same way: the
          // machine is awake now, and the stall said nothing about the model (#259).
          const suspended = trialResult.hostSuspendedMs !== undefined;
          if ((!trialResult.apiUnavailable && !suspended) || attempt >= TIMEOUT_RETRIES) break;
          attempt++;
          timeoutRetries++;
          console.log(
            `[timeout-retry] ${evalCase.id} trial ${trial + 1}: ` +
              `${suspended ? 'the host was suspended' : 'no model output'}, retrying (${attempt}/${TIMEOUT_RETRIES})`,
          );
        }

        allResults.push(trialResult);
        trialResults.push(trialResult);
        tryWriteResult(trialResult, b.defaultModel(), evalCase.tags);

        // Update the circuit-breaker counter before checking pass/fail so
        // that api-unavailable cases don't pollute the failure output.
        // A suspend explains a dead-looking trial, so it doesn't count towards
        // "the endpoint is down".
        if (trialResult.apiUnavailable && trialResult.hostSuspendedMs === undefined) {
          consecutiveApiUnavailable++;
        } else {
          consecutiveApiUnavailable = 0;
        }
      }

      // Reliability verdict over the scored (non-api-unavailable) trials.
      // Multi-trial semantics: FAIL only when every scored trial failed —
      // a mixed result is FLAKY, reported but not a vitest failure, since
      // "solvable but unreliable" needs investigation, not a red build.
      const scoredTrials = trialResults.filter((r) => !r.apiUnavailable && r.hostSuspendedMs === undefined);
      const passes = scoredTrials.filter((r) => r.passed).length;
      if (TRIALS > 1 && scoredTrials.length > 0) {
        reliabilityRows.push({ caseId: evalCase.id, trials: scoredTrials.length, passes });
        if (passes > 0 && passes < scoredTrials.length) {
          console.log(`[flaky] ${evalCase.id}: ${passes}/${scoredTrials.length} trials passed`);

          // A flaky case used to report its RATE and throw away the evidence: the
          // failing trajectories were only dumped when a case failed OUTRIGHT. So
          // `fix-simple-bug: 13/25` told us the product's central task is a coin
          // flip and gave us nothing to act on. The failing trial is the whole
          // point — it is where the cause is.
          const firstFail = scoredTrials.find((r) => !r.passed);
          if (firstFail) {
            const why = firstFail.failures.map((f) => `      - ${f}`).join('\n');
            const traj = firstFail.trajectory
              .filter((e) => e.type !== 'text')
              .slice(0, 12)
              .map((e) => {
                if (e.type === 'tool_call') return `      → ${e.name}(${JSON.stringify(e.input).slice(0, 110)})`;
                if (e.type === 'tool_result')
                  return `      ← ${e.name}${e.isError ? ' [ERROR]' : ''}: ${e.result.replace(/\s+/g, ' ').slice(0, 110)}`;
                return `      · ${e.type}`;
              })
              .join('\n');
            console.log(`  why a failing trial failed:\n${why}\n  its trajectory:\n${traj}\n`);
          }
        }
      }

      const result = scoredTrials.find((r) => !r.passed) ?? trialResults[trialResults.length - 1];
      const caseFailed = TRIALS > 1 ? scoredTrials.length > 0 && passes === 0 : !result.passed;

      if (caseFailed || (scoredTrials.length === 0 && trialResults.length > 0)) {
        if (scoredTrials.length === 0 && result.hostSuspendedMs !== undefined) {
          throw new Error(
            `Agent case "${evalCase.id}" host-suspended: every trial ran across a host suspend ` +
              `(${Math.round(result.hostSuspendedMs / 1000)}s on the last). Not a behavioral result; rerun awake.`,
          );
        }
        if (result.apiUnavailable) {
          // Surface as a distinct infra signal, not a model regression.
          throw new Error(
            `Agent case "${evalCase.id}" api-unavailable: ` +
              `the model produced no output within the case timeout. ` +
              `This is an API availability problem, not a behavioral regression. ` +
              `Re-run when the API is healthy, or increase SIDECAR_EVAL_CASE_TIMEOUT.`,
          );
        }
        const lines = [`Agent case "${evalCase.id}" regressed:`];
        for (const f of result.failures) lines.push(`  - ${f}`);
        lines.push('');
        lines.push('--- trajectory (last 20 events) ---');
        for (const ev of result.trajectory.slice(-20)) {
          if (ev.type === 'tool_call') {
            lines.push(`→ ${ev.name}(${JSON.stringify(ev.input).slice(0, 120)})`);
          } else if (ev.type === 'tool_result') {
            const preview = ev.result.length > 100 ? ev.result.slice(0, 100) + '...' : ev.result;
            lines.push(`← ${ev.name}${ev.isError ? ' [ERROR]' : ''}: ${preview.replace(/\n/g, ' ')}`);
          } else if (ev.type === 'text' && ev.text.trim()) {
            const preview = ev.text.length > 100 ? ev.text.slice(0, 100) + '...' : ev.text;
            lines.push(`TEXT: ${preview.replace(/\n/g, ' ')}`);
          }
        }
        lines.push('');
        lines.push('--- workspace after ---');
        for (const [p, content] of Object.entries(result.workspaceAfter)) {
          const preview = content.length > 200 ? content.slice(0, 200) + '...' : content;
          lines.push(`${p}: ${preview.replace(/\n/g, ' ')}`);
        }
        const msg = lines.join('\n');
        appendFailure('agent loop', evalCase.id, msg);
        throw new Error(msg);
      }
    });
  }

  it('summary', () => {
    const { passed, scored, unavailable: unanswered } = agentScoreCounts(allResults);
    writeSummary(passed, scored, unanswered);
    // Denominator integrity, stated rather than left to be noticed. A run that
    // recorded fewer trials than it requested, or that retried timeouts, is not
    // directly comparable with one that did neither — and the shortfall lands on
    // the SLOWEST arm, which is exactly the one a comparison would flatter.
    const expectedTrials = scheduledCases * TRIALS;
    const unavailable = allResults.filter((r) => r.apiUnavailable).length;
    const suspendedOut = allResults.filter((r) => r.hostSuspendedMs !== undefined && !r.apiUnavailable).length;
    if (timeoutRetries > 0 || allResults.length !== expectedTrials || unavailable > 0 || suspendedOut > 0) {
      console.log(
        `\n[denominator] recorded ${allResults.length} of ${expectedTrials} requested trials` +
          (timeoutRetries > 0 ? ` | ${timeoutRetries} timeout retr${timeoutRetries === 1 ? 'y' : 'ies'}` : '') +
          (unavailable > 0 ? ` | ${unavailable} excluded as api-unavailable` : '') +
          (suspendedOut > 0 ? ` | ${suspendedOut} excluded as host-suspended` : '') +
          (allResults.length !== expectedTrials
            ? ' | INCOMPLETE — do not compare this run against a complete one'
            : ''),
      );
    }
    console.log('\n\n' + renderAgentReport(allResults));
    if (reliabilityRows.length > 0) {
      console.log('\n\n' + renderReliabilityReport(reliabilityRows));

      // Persist the baseline. A per-case pass rate is not a log line — it is the
      // instrument that says which cases can inform an ablation for THIS model
      // (only the ones that can go either way) and which are saturated and can
      // never inform one at any sample size. It has to outlive the run.
      const out = process.env.SIDECAR_RELIABILITY_OUT;
      if (out) {
        const fs = require('node:fs') as typeof import('node:fs');
        const path = require('node:path') as typeof import('node:path');
        fs.mkdirSync(path.dirname(out), { recursive: true });
        fs.writeFileSync(
          out,
          JSON.stringify(
            { model: backend?.defaultModel() ?? 'unknown', trials: TRIALS, rows: reliabilityRows },
            null,
            2,
          ),
        );
      }
    }
  });
});

if (!backend) {
  // No backend available — log once so CI output is clear, then exit.
  // This replaces the old describe.skipIf block whose "no backend available"
  // title was consistently misread by models as a test failure.
  console.warn(
    '\n[eval:smoke] No backend available — set SIDECAR_EVAL_BACKEND (anthropic/openai/groq) ' +
      'and the corresponding API key, or start a local Ollama daemon, then re-run.\n',
  );
}
