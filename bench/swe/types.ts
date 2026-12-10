// ---------------------------------------------------------------------------
// SWE-bench Lite — data model (external benchmark Phase 2).
//
// A SYSTEM-LEVEL benchmark: it scores the whole agent (SideCar's loop + a model
// + a real repo), end-to-end, on real GitHub issues. The flagship metric is an
// ABLATION — the same model run with the scaffolding harness ON vs OFF — because
// the delta is the thing no bare agent-wrapper can produce.
//
// Scoring (apply the patch, run the repo's FAIL_TO_PASS + PASS_TO_PASS tests in
// the task's environment) is DELEGATED to the official `swebench` harness, which
// is Docker-based. This module never runs tests; it produces predictions in the
// official format and computes the ablation from the harness's resolved report.
// See bench/swe/README.md for the end-to-end protocol.
// ---------------------------------------------------------------------------

/** One SWE-bench task (a real GitHub issue + its test oracle). */
export interface SweTask {
  /** e.g. "django__django-12345" — the official prediction key. */
  instance_id: string;
  /** "owner/repo". */
  repo: string;
  /** Commit to check the repo out at before the agent runs. */
  base_commit: string;
  /** The issue text handed to the agent as the task. */
  problem_statement: string;
  /** Tests that must flip fail→pass for the task to count as resolved. */
  fail_to_pass: string[];
  /** Tests that must stay passing (no regressions). */
  pass_to_pass: string[];
  /** The reference fix (NOT shown to the agent — for analysis only). */
  patch?: string;
  /** Python version / env hint, when present. */
  version?: string;
}

/**
 * Ablation arms. The core two are `scaffold-on` (full harness) vs `scaffold-off`
 * (bare loop). `gate-only` decomposes the harness to localize *which* scaffold
 * helps or harms (the do-no-harm investigation). `scaffold-on-ratchet` is
 * `scaffold-on` + the keep-best ratchet — isolates what the ratchet's do-no-harm
 * revert changes relative to the established (pre-ratchet) scaffold-on arm.
 */
export type ArmName = 'scaffold-on' | 'scaffold-off' | 'gate-only' | 'scaffold-on-ratchet' | 'scaffold-on-noratchet';

/** A generated prediction for one task on one arm. */
export interface SwePrediction {
  instance_id: string;
  arm: ArmName;
  /** Unified diff the agent produced (empty string = no edit / gave up). */
  model_patch: string;
  /** Wall-clock for the agent run, for the latency side of the ablation. */
  durationMs: number;
  /**
   * The part of durationMs spent before the agent started: clone reset, venv
   * build, RAG index, cold start. It fell on whichever arm ran a repo's first
   * task, so latency comparisons subtract it. Absent in older runs.
   */
  setupMs?: number;
  /**
   * F1 failure-taxonomy bucket the loop classified this run into (null =
   * natural completion). Diagnostic only — never reaches the official
   * predictions JSONL (toPredictionsJsonl projects instance_id/model_patch
   * only); it's the "why did this run end" signal for investigating scaffold
   * behavior (e.g. do-no-harm bail-early analysis). Undefined for older
   * predictions.meta.jsonl files written before this field existed.
   */
  terminationBucket?: SweTerminationBucket | null;
  /**
   * Number of tool calls the agent issued. Zero + empty patch = the run never
   * engaged the repo (model-request timeout / stall) — an infrastructure
   * failure the ablation excludes rather than counting as a capability failure.
   * Undefined on meta files written before this field existed (treated as
   * non-infra so old runs are unaffected).
   *
   * Too narrow on its own: it only catches runs that never engaged. Failures
   * observed 2026-08-18 ran 6 and 8 turns before the backend dropped, so they
   * scored as capability failures. `failureReason` closes that gap.
   */
  toolCalls?: number;
  /**
   * Thrown error message when the solve did not complete cleanly (null = clean
   * completion). Distinguishes an infra abort — timeout, fetch failure, stream
   * close — from a genuine capability failure; both previously serialised to an
   * indistinguishable empty patch. Classify with `isInfraFailure` from
   * `failureClassification.ts`. Diagnostic only: never reaches the official
   * predictions JSONL, which projects instance_id/model_patch only. Undefined
   * on meta files written before this field existed.
   */
  failureReason?: string | null;
  /**
   * Touched paths the patch capture left out, and why (outside the clone, a
   * scratch file since removed, gitignored). Absent when none were.
   */
  captureDropped?: import('./captureDiff.js').DroppedPath[];
  /**
   * Why the patch capture itself failed, when it did -- the patch is then ''.
   * Before this field an empty patch could mean either "no change" or "the
   * capture threw", and nothing told them apart.
   */
  captureError?: string;
  /** Non-file-tool paths recovered from Git for this prediction. */
  shellChanged?: string[];
  /** Why automatic shell-path capture was suppressed as possible repo drift. */
  shellChangeDrift?: import('./captureDiff.js').ShellChangeDrift;
  /**
   * Did the RAG retrieve a file the gold patch touches within the top-k
   * (localization recall)? SWE-bench as a retrieval benchmark. Undefined when
   * the gold patch wasn't available (or on older meta files).
   */
  retrievalRecall?: boolean;
  /**
   * True when the keep-best ratchet reverted scaffold-tail changes in this
   * run (detected from the ♻️ revert marker in the loop's output). Only
   * meaningful on the `scaffold-on-ratchet` arm; undefined on meta files
   * written before this field existed.
   */
  ratchetReverted?: boolean;
  /**
   * Peak prompt-token count the backend actually prefilled across the solve's
   * turns (Ollama's prompt_eval_count via usage.inputTokens) — the ground-truth
   * context size, for spotting ballooning (a single huge tool output, RAG
   * over-injection, unbounded history). Undefined on meta files written before
   * this field existed.
   */
  peakInputTokens?: number;
  /**
   * Loop iterations the agent ran (model generation passes) — the highest
   * iteration number the loop reached before terminating. This is the on-vs-off
   * cost axis: scaffold-on can drive MORE turns (each an extra full model pass)
   * when a gate re-prompts or an autofix bounces an edit, so a slower on arm is
   * explained by turns, not just wall-clock. Undefined on meta files written
   * before this field existed.
   */
  turns?: number;
  /**
   * How many times the scaffold actually fired this run (gate re-prompts,
   * autofixes, nudges) — from the loop's onOutcome meta. Zero on scaffold-off.
   * A high count on scaffold-on with WORSE resolution is the smoking gun for a
   * harmful scaffold (the mechanism behind the old critic regression); a high
   * count with BETTER resolution is the scaffold earning its latency. Undefined
   * on meta files written before this field existed.
   */
  scaffoldInterventions?: number;
  /**
   * The part of scaffoldInterventions from verification gates -- what the
   * scaffold-off arm switches off. Undefined on meta files before 2026-10-17.
   */
  verificationGates?: number;
  /**
   * The part from loop controls (action reprompts, malformed calls, degenerate
   * turns, stub retries, the unapplied-edit nudge), which run in BOTH arms -- a
   * non-zero count on scaffold-off is expected, not a leak (#196).
   */
  loopControls?: number;
  /**
   * Per-run counts of the loop's STRUCTURED decisions, keyed kind.action and
   * kind.detail — e.g. `completion_gate.fired`, `completion_gate.finding.
   * needsTestRun`, `keep_best_ratchet.reason.overengineering`. The
   * `scaffoldInterventions` count above says only HOW MANY times the scaffold
   * fired; these say WHICH mechanism fired and why, so an A/B on one finding
   * can confirm its own trigger from the predictions row instead of parsing
   * trajectories (or, as in the PR #70 run, inferring it from firing rates
   * because the log line names neither the finding nor the injected text).
   * Undefined on meta files written before this field existed.
   */
  decisionCounts?: Record<string, number>;
  /** The backend the client resolved to for this task -- recorded, never assumed. */
  provider?: string;
  /**
   * The environment the model's commands ran in (#472). `venv`: the task's own
   * environment, with its dependencies installed. `isolated-host`: no task
   * environment; a throwaway venv over the host Python, so installs stay in
   * this task. `none`: the host Python itself. Split results by it: a task
   * without `venv` cannot reproduce or verify its fix. Undefined on meta files
   * written before this field existed.
   */
  taskEnv?: 'venv' | 'isolated-host' | 'none';
  /**
   * The run's token usage, summed over every model request (#261). Anthropic
   * reports the three input kinds separately: `input` is uncached input only.
   * Undefined on meta files written before this field existed.
   */
  tokens?: RunTokenTotals;
  /** cacheRead / (input + cacheCreation + cacheRead); null when no input was reported. */
  cacheHitRate?: number | null;
  /** Cache-aware USD cost at list prices; null for a model with no price (local Ollama). */
  costUsd?: number | null;
  /**
   * Time the host spent suspended during the task (wall clock ahead of the
   * monotonic clock past 30 s, #259). Present only when it happened; the task's
   * failureReason then starts "host suspended for", which classifies as infra.
   */
  suspendedMs?: number;
}

/** Token totals for one SWE run. */
export interface RunTokenTotals {
  input: number;
  output: number;
  cacheCreation: number;
  cacheRead: number;
}

/** One line of the official `swebench` predictions JSONL. */
export interface OfficialPrediction {
  instance_id: string;
  model_name_or_path: string;
  model_patch: string;
}

export interface ArmReport {
  arm: ArmName;
  resolved: number;
  total: number;
  /** resolved / total in [0,1]. */
  resolveRate: number;
  /** Mean agent wall-clock across the arm's tasks. */
  meanDurationMs: number;
  /** Mean loop iterations (model generation passes) across the arm's tasks —
   *  the turn-count axis of the on-vs-off cost comparison. 0 on older meta files
   *  that predate the `turns` field. */
  meanTurns: number;
  /** Mean scaffold interventions (gate re-prompts, autofixes, nudges) across the
   *  arm's tasks. ~0 on scaffold-off; the on-arm value paired with the resolve
   *  delta says whether the scaffold's firing helped or hurt. */
  meanScaffoldInterventions: number;
  /** instance_ids the official harness marked resolved. */
  resolvedIds: string[];
  /** Tasks where the agent produced no patch at all. */
  emptyPatches: number;
  /**
   * Tasks excluded from this arm as infrastructure failures (zero tool calls +
   * empty patch — a stall or model-request timeout, not the model failing).
   * Counted over the full task set, before exclusion, for reporting.
   */
  infraFailures: number;
  /** Mean `costUsd` over the arm's priced runs; null when none was priced (#261). */
  meanCostUsd: number | null;
  /** Total cost of the arm's priced runs divided by resolved tasks; null with no price or no resolve. */
  costPerResolvedUsd: number | null;
  /**
   * Scored runs that ended on the per-task timeout, and their median turns
   * (#293). When many runs time out well short of the iteration budget, the
   * time limit, not the product's iteration ceiling, decided the result.
   * Optional on reports built before the field existed.
   */
  timedOut?: number;
  medianTurnsTimedOut?: number | null;
}

/**
 * Statistical rigor on the paired ablation (workstreams #1). Without this the
 * lift is a bare point estimate; with it every claim carries uncertainty and a
 * significance verdict, so a noise-sized lift can't masquerade as a real one.
 */
export interface AblationSignificance {
  /** Discordant pairs the harness rescued (on✓/off✗) — McNemar's b. */
  rescued: number;
  /** Discordant pairs the harness regressed (on✗/off✓) — McNemar's c. */
  regressed: number;
  /** rescued + regressed. The only pairs that carry effect information. */
  discordant: number;
  /** McNemar exact two-sided p-value for "harness has no effect". */
  pValue: number;
  /** pValue < 0.05 — is the lift distinguishable from noise at this n? */
  significant: boolean;
  /** Wilson 95% CI for the scaffold-on resolve rate, [low, high]. */
  onCI: [number, number];
  /** Wilson 95% CI for the scaffold-off resolve rate. */
  offCI: [number, number];
  /** 95% CI for the lift (paired difference of rates). */
  liftCI: [number, number];
}

export interface AblationReport {
  on: ArmReport;
  off: ArmReport;
  /** resolveRate(on) − resolveRate(off). The headline number: harness lift. */
  liftPct: number;
  /** Tasks resolved ONLY with the harness on (what the scaffolding rescued). */
  rescuedIds: string[];
  /** Tasks resolved ONLY with the harness off (scaffolding regressions). */
  regressedIds: string[];
  /** meanDuration(on) − meanDuration(off): the latency the harness costs. */
  latencyDeltaMs: number;
  /**
   * Tasks dropped from the paired comparison because at least one arm was an
   * infrastructure failure (zero tool calls + empty patch). Excluding them
   * keeps a stalled/timed-out run from being scored as the model — or the
   * scaffold — failing the task. The on/off rates and lift are computed over
   * the surviving tasks only.
   */
  infraExcludedIds: string[];
  /**
   * Tasks dropped because one arm has no prediction for them (a stopped or
   * killed run). Counting the missing row as unresolved scored a task cut
   * between its arms as rescued or regressed.
   */
  unpairedIds: string[];
  /** Uncertainty + significance on the paired lift. */
  significance: AblationSignificance;
}

/**
 * How a SWE run ended: the loop's failure bucket, or `harness-timeout` when the
 * per-task timer stopped it. The loop sees that stop as an abort, and the
 * taxonomy scores an abort as success (a user Stop), so a timed-out run used to
 * be written as `natural` (#271).
 */
export type SweTerminationBucket = import('../../src/agent/failureTaxonomy.js').FailureBucket | 'harness-timeout';
