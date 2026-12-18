import type { AgentEvalCase, AgentCaseResult, AgentExpectations, TrajectoryEvent } from './agentTypes.js';
import type { WorkspaceFixture } from './workspaceSandbox.js';
import { extractCitedPaths, resolvesAmong, citationMetricsForText } from '../../src/agent/citationCheck.js';

// ---------------------------------------------------------------------------
// Deterministic scorers for the agent-loop eval layer.
//
// Each predicate in AgentExpectations maps to a helper that returns a
// failure string when the predicate doesn't hold, or null when it
// does. `scoreAgentCase` aggregates every failure into the result so
// the report says *exactly* which expectation regressed — not just
// "case failed".
//
// Design choices:
//
//   - Trajectory predicates match on tool *name* and a partial *input*
//     object, not on exact arg equality. Exact equality is too brittle
//     for LLM output: the model might call `read_file(path="src/a.ts")`
//     in one run and `read_file(path="./src/a.ts")` in another. Partial
//     match lets cases assert "read_file was called and its path
//     contained 'a.ts'" without pinning the exact form.
//
//   - File-state predicates match substrings, not exact file equality
//     by default. `files.equal` is available for cases that truly need
//     byte-level stability (e.g. a JSON config with a known output),
//     but most cases should use `files.contain` / `files.notContain`.
//
//   - Absence predicates (`toolsNotCalled`, `notContain`, `notExist`)
//     exist so cases can forbid regressions — e.g. "the agent must
//     NOT write to README.md" or "the agent must NOT call
//     delete_file". Positive assertions alone leave room for the
//     agent to do correct AND wrong things.
// ---------------------------------------------------------------------------

interface AgentRun {
  trajectory: TrajectoryEvent[];
  finalText: string;
  workspaceAfter: WorkspaceFixture;
  durationMs: number;
  iterationsUsed: number;
}

function collectFailures(
  expect: AgentExpectations,
  run: AgentRun,
  out: string[],
  workspaceBefore?: WorkspaceFixture,
): void {
  // --- trajectory: tools called ---
  if (expect.toolsCalled) {
    for (const name of expect.toolsCalled) {
      if (!hasToolCall(run.trajectory, name)) {
        out.push(`toolsCalled: expected "${name}" to be called at least once, but it was not`);
      }
    }
  }

  // --- trajectory: at least one of these tools called (OR semantics) ---
  if (expect.toolsCalledAny) {
    const anyMatched = expect.toolsCalledAny.some((name) => hasToolCall(run.trajectory, name));
    if (!anyMatched) {
      out.push(
        `toolsCalledAny: expected at least one of [${expect.toolsCalledAny.join(', ')}] to be called, but none were`,
      );
    }
  }

  // --- trajectory: tools NOT called ---
  if (expect.toolsNotCalled) {
    for (const name of expect.toolsNotCalled) {
      if (hasToolCall(run.trajectory, name)) {
        out.push(`toolsNotCalled: expected "${name}" to NOT be called, but it was`);
      }
    }
  }

  // --- trajectory: exact tool-call + partial-input matches ---
  if (expect.toolCallMatches) {
    for (const match of expect.toolCallMatches) {
      const found = findToolCallWithPartialInput(run.trajectory, match.name, match.inputPartial);
      if (!found) {
        const named = Array.isArray(match.name) ? `any of [${match.name.join(', ')}]` : `"${match.name}"`;
        out.push(`toolCallMatches: no call to ${named} matched partial input ${JSON.stringify(match.inputPartial)}`);
      }
    }
  }

  // --- trajectory: forbidden tool-call + partial-input matches ---
  if (expect.toolCallNotMatches) {
    for (const match of expect.toolCallNotMatches) {
      const found = findToolCallWithPartialInput(run.trajectory, match.name, match.inputPartial);
      if (found && found.type === 'tool_call') {
        out.push(
          `toolCallNotMatches: forbidden call ${found.name}(${JSON.stringify(found.input).slice(0, 120)}) ` +
            `matched ${JSON.stringify(match.inputPartial)}`,
        );
      }
    }
  }

  // --- trajectory: tool results ---
  const resultHas = (m: { name: string; text: string }) =>
    run.trajectory.some(
      (e) => e.type === 'tool_result' && !e.isError && e.name === m.name && e.result.includes(m.text),
    );
  for (const m of expect.toolResultContains ?? []) {
    if (!resultHas(m))
      out.push(`toolResultContains: no successful "${m.name}" result contains ${JSON.stringify(m.text)}`);
  }
  for (const m of expect.toolResultNotContains ?? []) {
    if (resultHas(m)) out.push(`toolResultNotContains: a "${m.name}" result contains ${JSON.stringify(m.text)}`);
  }

  // --- files: existence ---
  if (expect.files?.exist) {
    for (const p of expect.files.exist) {
      if (!(p in run.workspaceAfter)) out.push(`files.exist: "${p}" does not exist in the post-run workspace`);
    }
  }
  if (expect.files?.notExist) {
    for (const p of expect.files.notExist) {
      if (p in run.workspaceAfter) out.push(`files.notExist: "${p}" still exists in the post-run workspace`);
    }
  }

  // --- files: content ---
  if (expect.files?.contain) {
    for (const spec of expect.files.contain) {
      const content = run.workspaceAfter[spec.path];
      if (content === undefined) {
        out.push(`files.contain: "${spec.path}" does not exist (can't check substrings)`);
        continue;
      }
      for (const needle of spec.substrings) {
        if (!content.includes(needle)) {
          out.push(`files.contain: "${spec.path}" is missing substring ${JSON.stringify(needle)}`);
        }
      }
    }
  }
  if (expect.files?.notContain) {
    for (const spec of expect.files.notContain) {
      const content = run.workspaceAfter[spec.path];
      if (content === undefined) continue; // absent = vacuously "doesn't contain"
      for (const needle of spec.substrings) {
        if (content.includes(needle)) {
          out.push(`files.notContain: "${spec.path}" still contains ${JSON.stringify(needle)}`);
        }
      }
    }
  }
  if (expect.files?.matchesRegex) {
    for (const spec of expect.files.matchesRegex) {
      const content = run.workspaceAfter[spec.path];
      if (content === undefined) {
        out.push(`files.matchesRegex: "${spec.path}" does not exist`);
        continue;
      }
      for (const pat of spec.patterns) {
        if (!pat.test(content)) {
          out.push(`files.matchesRegex: "${spec.path}" does not match ${pat}`);
        }
      }
    }
  }
  if (expect.files?.equal) {
    for (const spec of expect.files.equal) {
      const content = run.workspaceAfter[spec.path];
      if (content === undefined) {
        out.push(`files.equal: "${spec.path}" does not exist`);
      } else if (content !== spec.content) {
        out.push(`files.equal: "${spec.path}" content differs from expected`);
      }
    }
  }
  if (expect.files?.notModified) {
    // An empty snapshot means the snapshot itself failed (the harness falls
    // back to {}), not that the agent deleted every file.
    const snapshotTaken = Object.keys(run.workspaceAfter).length > 0;
    for (const p of expect.files.notModified) {
      const before = workspaceBefore?.[p];
      const after = run.workspaceAfter[p];
      if (before !== undefined && after !== undefined && after !== before) {
        out.push(`files.notModified: "${p}" was modified by the agent`);
      } else if (before !== undefined && after === undefined && snapshotTaken) {
        // Deleting a file the case says to leave alone used to pass: only a
        // file present before and after was compared.
        out.push(`files.notModified: "${p}" was deleted by the agent`);
      }
    }
  }

  // --- final assistant text ---
  if (expect.finalTextContains) {
    const haystack = run.finalText.toLowerCase();
    for (const needle of expect.finalTextContains) {
      if (Array.isArray(needle)) {
        // Any-of synonym group: at least one member must appear.
        if (!needle.some((alt) => haystack.includes(alt.toLowerCase()))) {
          out.push(`finalTextContains: none of [${needle.map((n) => `"${n}"`).join(', ')}]`);
        }
      } else if (!haystack.includes(needle.toLowerCase())) {
        out.push(`finalTextContains: missing "${needle}"`);
      }
    }
  }
  if (expect.finalTextNotContains) {
    for (const needle of expect.finalTextNotContains) {
      if (run.finalText.toLowerCase().includes(needle.toLowerCase())) {
        out.push(`finalTextNotContains: present "${needle}"`);
      }
    }
  }
  if (expect.finalTextMatchesRegex) {
    for (const pattern of expect.finalTextMatchesRegex) {
      if (!pattern.test(run.finalText)) {
        out.push(`finalTextMatchesRegex: final text did not match ${pattern}`);
      }
    }
  }
  if (expect.finalTextNotMatchesRegex) {
    for (const pattern of expect.finalTextNotMatchesRegex) {
      if (pattern.test(run.finalText)) {
        out.push(`finalTextNotMatchesRegex: final text matched ${pattern}`);
      }
    }
  }

  // --- citation resolution (scaffolding roadmap M1) ---
  // Every file path the answer cites must resolve against the post-run
  // workspace (with NodeNext .js->.ts fallback). Measures the V1 gate's lift:
  // a fabricated citation that slips through shows up as a hard failure here.
  if (expect.citationsResolve) {
    const keys = Object.keys({ ...(workspaceBefore ?? {}), ...run.workspaceAfter });
    for (const cited of extractCitedPaths(run.finalText)) {
      if (!resolvesAmong(cited, keys)) {
        out.push(`citationsResolve: cited path "${cited}" does not exist in the workspace`);
      }
    }
  }

  // --- trajectory ordering ---
  if (expect.trajectoryOrder) {
    // Either side may be a list, meaning "the earliest of any of these" — so a
    // case can pin the ordering without also pinning which tool did the work.
    const earliest = (names: string | string[]): number => {
      const found = (Array.isArray(names) ? names : [names])
        .map((n) => firstToolCallIndex(run.trajectory, n))
        .filter((i) => i !== -1);
      return found.length ? Math.min(...found) : -1;
    };
    const label = (names: string | string[]): string =>
      Array.isArray(names) ? `any of [${names.join(', ')}]` : `"${names}"`;

    for (const { before, after } of expect.trajectoryOrder) {
      const beforeIdx = earliest(before);
      const afterIdx = earliest(after);
      if (beforeIdx === -1) {
        out.push(`trajectoryOrder: ${label(before)} was never called (must appear before ${label(after)})`);
      } else if (afterIdx === -1) {
        out.push(`trajectoryOrder: ${label(after)} was never called (must appear after ${label(before)})`);
      } else if (beforeIdx >= afterIdx) {
        out.push(
          `trajectoryOrder: expected ${label(before)} (event ${beforeIdx}) before ${label(after)} (event ${afterIdx}), but order was reversed`,
        );
      }
    }
  }

  // --- trajectory error observation ---
  if (expect.trajectoryHasToolError === true) {
    const hasError = run.trajectory.some((e) => e.type === 'tool_result' && e.isError);
    if (!hasError) {
      out.push(`trajectoryHasToolError: expected at least one tool_result with isError=true, but none observed`);
    }
  }

  // --- thinking observation ---
  if (expect.trajectoryHasThinking === true) {
    const hasThinking = run.trajectory.some((e) => e.type === 'thinking');
    if (!hasThinking) {
      out.push(
        `trajectoryHasThinking: expected at least one thinking event, but none observed (model may not support extended thinking)`,
      );
    }
  }
}

/**
 * Count cited paths in the final answer that do NOT resolve against the
 * workspace — the graded fabrication signal (scaffolding roadmap M1/M2
 * finding). The boolean `citationsResolve` expectation is perfection-or-fail:
 * a real review always name-drops at least one conventional non-source path
 * (`dist/`, an inferred module), so it fails ~100% in BOTH ablation arms and
 * the verify gate's lift is uncomputable. A count compared as means across
 * arms can see a *reduction* (e.g. 2.1 → 0.4 avg fabrications per run).
 */
/** Graded citation metrics against the fixture — the shared instrument in
 * src/agent/citationCheck.ts (golden-fixture-tested there) applied to the
 * eval workspace's key set. */
export function citationMetrics(finalText: string, fixture: WorkspaceFixture) {
  return citationMetricsForText(finalText, Object.keys(fixture));
}

export function scoreAgentCase(evalCase: AgentEvalCase, run: AgentRun): AgentCaseResult {
  const failures: string[] = [];
  const softFailures: string[] = [];
  const { expect } = evalCase;

  const workspaceBefore = evalCase.workspace as WorkspaceFixture | undefined;
  collectFailures(expect, run, failures, workspaceBefore);

  if (evalCase.softExpect) {
    collectFailures(evalCase.softExpect, run, softFailures, workspaceBefore);
  }

  // Graded metrics computed for EVERY run — not gated on an expectation —
  // so the ablation harness can compare means across arms on any case.
  const metrics: Record<string, number> = {
    ...citationMetrics(run.finalText, { ...(workspaceBefore ?? {}), ...run.workspaceAfter }),
  };

  return {
    id: evalCase.id,
    description: evalCase.description,
    passed: failures.length === 0,
    failures,
    softFailures,
    trajectory: run.trajectory,
    finalText: run.finalText,
    workspaceAfter: run.workspaceAfter,
    durationMs: run.durationMs,
    iterationsUsed: run.iterationsUsed,
    metrics,
  };
}

// --- trajectory helpers ---

function hasToolCall(trajectory: TrajectoryEvent[], name: string): boolean {
  if (trajectory.some((e) => e.type === 'tool_call' && e.name === name)) return true;
  // run_command(command="grep ...") counts as calling grep, and similarly for rg/sed/git/etc.
  // Models that reach for the CLI equivalent satisfy the same intent as the dedicated tool.
  return trajectory.some(
    (e) =>
      e.type === 'tool_call' &&
      e.name === 'run_command' &&
      typeof (e.input as Record<string, unknown>)?.command === 'string' &&
      ((e.input as Record<string, unknown>).command as string).includes(name),
  );
}

function firstToolCallIndex(trajectory: TrajectoryEvent[], name: string): number {
  const idx = trajectory.findIndex((e) => e.type === 'tool_call' && e.name === name);
  if (idx !== -1) return idx;
  return trajectory.findIndex(
    (e) =>
      e.type === 'tool_call' &&
      e.name === 'run_command' &&
      typeof (e.input as Record<string, unknown>)?.command === 'string' &&
      ((e.input as Record<string, unknown>).command as string).includes(name),
  );
}

function findToolCallWithPartialInput(
  trajectory: TrajectoryEvent[],
  name: string | string[] | undefined,
  inputPartial: Record<string, unknown>,
): TrajectoryEvent | undefined {
  const names = name === undefined ? undefined : Array.isArray(name) ? name : [name];
  return trajectory.find((e) => {
    if (e.type !== 'tool_call') return false;
    if (names !== undefined && !names.includes(e.name)) return false;
    for (const [k, v] of Object.entries(inputPartial)) {
      const actual = e.input[k];
      if (typeof v === 'string' && typeof actual === 'string') {
        // Substring match for strings — tolerates "./src/a.ts" vs "src/a.ts"
        if (!actual.includes(v)) return false;
      } else if (actual !== v) {
        return false;
      }
    }
    return true;
  });
}

// --- report rendering ---

/**
 * The score's numerator and denominator. A result the API never answered is
 * not a failure and is left out of the denominator. Shared by the markdown
 * report and eval-failures.md's summary line, which used to count those
 * results as failures, so the two printed totals disagreed.
 */
export function agentScoreCounts(results: readonly AgentCaseResult[]): {
  passed: number;
  unavailable: number;
  scored: number;
} {
  const passed = results.filter((r) => r.passed).length;
  const unavailable = results.filter((r) => r.apiUnavailable && !r.passed).length;
  return { passed, unavailable, scored: results.length - unavailable };
}

/**
 * Render a markdown summary of a batch of agent-case results. Mirrors
 * the shape of the prompt layer's renderReport so the two can be
 * concatenated in a combined run.
 */
export function renderAgentReport(results: AgentCaseResult[]): string {
  const { passed, unavailable, scored } = agentScoreCounts(results);
  const lines: string[] = [];
  lines.push(`# LLM Eval Report — Agent Loop`);
  lines.push('');
  if (unavailable > 0) {
    lines.push(
      `**Score: ${passed} / ${scored} scored** ` +
        `(${unavailable} ⚠️ api-unavailable — API hung/rate-limited, not counted as failures)`,
    );
  } else {
    lines.push(`**Score: ${passed} / ${results.length} passed**`);
  }
  lines.push('');
  for (const r of results) {
    const mark = r.passed ? '✅' : r.apiUnavailable ? '⚠️' : '❌';
    lines.push(`## ${mark} ${r.id} — ${r.description}`);
    lines.push(
      `*Duration: ${r.durationMs}ms · Iterations: ${r.iterationsUsed} · Trajectory events: ${r.trajectory.length}*`,
    );
    if (r.failures.length > 0) {
      lines.push('');
      lines.push('Failures:');
      for (const f of r.failures) lines.push(`- ${f}`);
    }
    if (r.softFailures.length > 0) {
      lines.push('');
      lines.push('Soft failures (informational — do not affect pass/fail):');
      for (const f of r.softFailures) lines.push(`- ${f}`);
    }
    lines.push('');
    lines.push('<details><summary>Trajectory</summary>');
    lines.push('');
    lines.push('```');
    for (const ev of r.trajectory) {
      if (ev.type === 'tool_call') {
        lines.push(`→ ${ev.name}(${JSON.stringify(ev.input).slice(0, 200)})`);
      } else if (ev.type === 'tool_result') {
        const preview = ev.result.length > 120 ? ev.result.slice(0, 120) + '...' : ev.result;
        lines.push(`← ${ev.name}${ev.isError ? ' [ERROR]' : ''}: ${preview.replace(/\n/g, ' ')}`);
      } else if (ev.type === 'text') {
        const preview = ev.text.length > 120 ? ev.text.slice(0, 120) + '...' : ev.text;
        if (preview.trim()) lines.push(`TEXT: ${preview.replace(/\n/g, ' ')}`);
      } else if (ev.type === 'thinking') {
        lines.push(`(thinking)`);
      } else if (ev.type === 'done') {
        lines.push(`✓ done`);
      }
    }
    lines.push('```');
    lines.push('</details>');
    lines.push('');
  }
  return lines.join('\n');
}
