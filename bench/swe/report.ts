// ---------------------------------------------------------------------------
// SWE-bench ablation report — the flagship output.
//
// Leads with the harness lift (resolve-rate Δ), then the per-arm rates, the
// rescued/regressed task lists, the latency the harness cost, and the
// reproducibility envelope. Per ADR-006: weight-class-relative framing, the
// ablation delta is the headline, the raw rate is support.
// ---------------------------------------------------------------------------

import type { AblationReport, ArmReport } from './types.js';

export interface SweEnvelope {
  model: string;
  /** Only meaningful for local weights; omitted for hosted backends. */
  quantization?: string;
  backend: string;
  /** "SWE-bench_Lite slice (N)" + any repo filter. */
  dataset: string;
  taskCount: number;
  maxIterations: number;
  swebenchHarnessVersion: string;
  /** Scaffold version that produced the predictions — results are only
   *  comparable across matching versions (see src/agent/scaffoldVersion.ts). */
  scaffoldVersion?: string;
}

/** The fields of swe.eval.ts's run.manifest.json the envelope reads. */
export interface SweRunManifest {
  model: string;
  backend: string;
  maxIterations: number;
  scaffoldVersion: string;
}

/**
 * The run's own manifest is the source of truth for what produced the
 * predictions. The env fallbacks exist for prediction dirs that predate the
 * manifest; with them alone, a 50-iteration Anthropic run was reported as a
 * 20-iteration Ollama one.
 */
export function resolveEnvelopeRun(
  manifest: SweRunManifest | null,
  env: NodeJS.ProcessEnv,
  currentScaffoldVersion: string,
): Pick<SweEnvelope, 'model' | 'backend' | 'maxIterations' | 'scaffoldVersion' | 'quantization'> {
  const backend = manifest?.backend ?? 'ollama';
  return {
    model: manifest?.model ?? (env.SIDECAR_SWE_MODEL || 'gemma4:e4b'),
    backend,
    maxIterations: manifest?.maxIterations ?? parseInt(env.SIDECAR_SWE_MAX_ITERS ?? '50', 10),
    scaffoldVersion: manifest?.scaffoldVersion ?? (env.SIDECAR_SWE_SCAFFOLD_VERSION || currentScaffoldVersion),
    quantization: backend === 'ollama' ? env.SIDECAR_SWE_QUANT || 'unknown' : undefined,
  };
}

const pct = (x: number): string => `${(x * 100).toFixed(1)}%`;
const sec = (ms: number): string => `${(ms / 1000).toFixed(0)}s`;
/** A dollar figure, or an em dash when the run carried no price (local models, older meta files). */
const usd = (x: number | null): string => (x === null ? '—' : `$${x.toFixed(x < 1 ? 3 : 2)}`);

/** Share of an arm's runs that may time out before the warning fires. */
const TIMEOUT_WARN_SHARE = 0.2;

/**
 * Report lines for runs that ended on the per-task timeout (#293). Counted for
 * every arm that had any. Warns when more than a fifth of an arm's runs timed
 * out at a median under half the iteration budget, so the time limit, not the
 * product's iteration ceiling, decided those results. That is what happened to
 * nemotron-3-super at 40–70 s a turn: 2 of 4 runs cut off at 15–16 of 50
 * iterations.
 */
export function timeoutNotes(arms: readonly ArmReport[], maxIterations: number): string[] {
  const lines: string[] = [];
  for (const a of arms) {
    const n = a.timedOut ?? 0;
    if (n === 0) continue;
    const med = a.medianTurnsTimedOut ?? null;
    const medText = med === null ? '' : ` at a median of ${med} turns`;
    const share = a.total ? n / a.total : 0;
    const timeBound = share > TIMEOUT_WARN_SHARE && med !== null && med < maxIterations / 2;
    lines.push(
      timeBound
        ? `> ⚠️ **${a.arm}: ${n} of ${a.total} runs ended on the per-task timeout${medText}, under half the ` +
            `${maxIterations}-iteration budget.** The time limit, not the iteration ceiling, decided these runs; ` +
            `size SIDECAR_SWE_TASK_TIMEOUT to the model's seconds per turn × ${maxIterations}.`
        : `> ℹ️ ${a.arm}: ${n} of ${a.total} runs ended on the per-task timeout${medText}.`,
    );
  }
  return lines;
}

export function formatAblationReport(report: AblationReport, env: SweEnvelope): string {
  const lift = report.liftPct;
  const sg = report.significance;
  const signedPct = (x: number): string => `${x >= 0 ? '+' : ''}${pct(x)}`;
  const ci = (iv: [number, number]): string => `[${signedPct(iv[0])}, ${signedPct(iv[1])}]`;
  const lines: string[] = [];
  lines.push(`# SWE-bench Lite ablation — ${env.model}`);
  lines.push('');
  lines.push(
    `## Headline: scaffolding lift = ${signedPct(lift)} (95% CI ${ci(sg.liftCI)}), ` +
      `McNemar p = ${sg.pValue.toFixed(3)} — ${sg.significant ? '**significant**' : 'NOT significant'}`,
  );
  lines.push('');
  lines.push(
    `Same model, same ${env.taskCount}-task slice, same seed — only the SideCar harness differs. ` +
      `This delta is the number a bare agent-wrapper cannot produce.`,
  );
  lines.push('');
  // Honesty gate (workstreams #1): a lift whose CI straddles 0 / whose McNemar
  // p ≥ 0.05 is not distinguishable from noise. Say so, and say what it'd take.
  if (!sg.significant) {
    const need = sg.discordant === 0 ? 'any' : 'more';
    lines.push(
      `> ⚠️ **Not statistically resolvable at this n.** Only ${sg.discordant} discordant pair(s) ` +
        `(${sg.rescued} rescued, ${sg.regressed} regressed) — too few to separate this lift from chance ` +
        `(McNemar p = ${sg.pValue.toFixed(3)}). Report the on/off rates below, but do NOT claim a resolve ` +
        `lift until ${need} more tasks move the discordant count into a powered range. The behavioral signals ` +
        `(empty-patch rate, patch size, latency) are the usable evidence meanwhile.`,
    );
    lines.push('');
  }
  lines.push('## Reproducibility envelope');
  lines.push('');
  lines.push(
    `- model: \`${env.model}\` (${env.backend})${env.quantization ? `, quantization: **${env.quantization}**` : ''}`,
  );
  lines.push(`- dataset: ${env.dataset} · max agent iterations: ${env.maxIterations}`);
  lines.push(`- scored by official swebench harness ${env.swebenchHarnessVersion}`);
  if (env.scaffoldVersion)
    lines.push(`- **scaffold version: ${env.scaffoldVersion}** (results comparable only across matching versions)`);
  lines.push('');
  lines.push('## Resolve rates');
  lines.push('');
  lines.push(
    '| Arm | Resolved | Rate (95% CI) | Empty patches | Mean latency | Mean turns | Scaffold fires | Mean cost | Cost / resolved |',
  );
  lines.push('| --- | --- | --- | --- | --- | --- | --- | --- | --- |');
  const armCI: Record<string, [number, number]> = { [report.on.arm]: sg.onCI, [report.off.arm]: sg.offCI };
  for (const a of [report.on, report.off]) {
    const [lo, hi] = armCI[a.arm];
    lines.push(
      `| ${a.arm} | ${a.resolved} / ${a.total} | ${pct(a.resolveRate)} [${pct(lo)}, ${pct(hi)}] | ${a.emptyPatches} | ` +
        `${sec(a.meanDurationMs)} | ${a.meanTurns.toFixed(1)} | ${a.meanScaffoldInterventions.toFixed(1)} | ` +
        `${usd(a.meanCostUsd ?? null)} | ${usd(a.costPerResolvedUsd ?? null)} |`,
    );
  }
  lines.push('');
  if (report.infraExcludedIds.length || report.on.infraFailures || report.off.infraFailures) {
    lines.push(
      `> ℹ️ **${report.infraExcludedIds.length} task(s) excluded as infrastructure failures** ` +
        `(agent issued zero tool calls + empty patch — a model-request timeout or stall, not a ` +
        `capability signal): scaffold-on stalled on ${report.on.infraFailures}, scaffold-off on ` +
        `${report.off.infraFailures}. Rates above are over the ${report.on.total} surviving tasks; ` +
        `a task counts only if BOTH arms actually engaged the repo. Excluded: ` +
        `${report.infraExcludedIds.join(', ') || 'none'}.`,
    );
    lines.push('');
  }
  if (report.unpairedIds.length) {
    lines.push(
      `> ℹ️ **${report.unpairedIds.length} task(s) excluded: no prediction in one arm** (a stopped or killed ` +
        `run). Rates above compare only tasks both arms ran. Excluded: ${report.unpairedIds.join(', ')}.`,
    );
    lines.push('');
  }
  const timeouts = timeoutNotes([report.on, report.off], env.maxIterations);
  if (timeouts.length) {
    lines.push(...timeouts);
    lines.push('');
  }
  lines.push(
    `Latency cost of the harness: ${report.latencyDeltaMs >= 0 ? '+' : ''}${sec(report.latencyDeltaMs)} per task.`,
  );
  lines.push('');
  if (report.rescuedIds.length) {
    lines.push(`**Rescued by the harness** (${report.rescuedIds.length}): ${report.rescuedIds.join(', ')}`);
  }
  if (report.regressedIds.length) {
    lines.push(`**Regressed by the harness** (${report.regressedIds.length}): ${report.regressedIds.join(', ')}`);
  }
  return lines.join('\n');
}

/**
 * Render the third-arm section: scaffold-on-ratchet vs scaffold-on.
 * Same honesty rules as the headline — resolve claims need McNemar; the
 * over-engineering-rate drop is the behavioral signal that is measurable
 * at small n (workstreams #0: patch minimality, not resolve harm rate).
 */
export function formatRatchetSection(cmp: import('./ablation.js').RatchetComparison): string {
  const sg = cmp.significance;
  const signedPct = (x: number): string => `${x >= 0 ? '+' : ''}${pct(x)}`;
  const b = (n: number): string => `${Math.round(n)}b`;
  const lines: string[] = [];
  lines.push('## Third arm: keep-best ratchet (scaffold-on-ratchet vs scaffold-on)');
  lines.push('');
  lines.push('| Arm | Resolved | Rate | Mean patch | Mean patch (unresolved) | Mean latency |');
  lines.push('| --- | --- | --- | --- | --- | --- |');
  lines.push(
    `| scaffold-on | ${cmp.on.resolved} / ${cmp.on.total} | ${pct(cmp.on.resolveRate)} | ` +
      `${b(cmp.meanPatchBytesOn)} | ${b(cmp.meanUnresolvedPatchBytesOn)} | ${sec(cmp.on.meanDurationMs)} |`,
  );
  lines.push(
    `| scaffold-on-ratchet | ${cmp.ratchet.resolved} / ${cmp.ratchet.total} | ${pct(cmp.ratchet.resolveRate)} | ` +
      `${b(cmp.meanPatchBytesRatchet)} | ${b(cmp.meanUnresolvedPatchBytesRatchet)} | ${sec(cmp.ratchet.meanDurationMs)} |`,
  );
  lines.push('');
  const oeDelta = cmp.meanUnresolvedPatchBytesRatchet - cmp.meanUnresolvedPatchBytesOn;
  lines.push(
    `**Over-engineering rate** (mean patch bytes with no pass-signal gain): ` +
      `${b(cmp.meanUnresolvedPatchBytesOn)} → ${b(cmp.meanUnresolvedPatchBytesRatchet)} ` +
      `(${oeDelta >= 0 ? '+' : ''}${b(oeDelta)}). Ratchet reverted in ${pct(cmp.revertRate)} of ratchet-arm runs.`,
  );
  lines.push('');
  lines.push(
    `Resolve delta (ratchet − scaffold-on): ${signedPct(cmp.resolveDeltaPct)}, ` +
      `McNemar p = ${sg.pValue.toFixed(3)} — ${sg.significant ? '**significant**' : 'NOT significant'} ` +
      `(${sg.rescued} rescued, ${sg.regressed} regressed).`,
  );
  if (cmp.regressedIds.length > 0) {
    lines.push('');
    lines.push(
      `> ⚠️ **Do-no-harm check:** the ratchet un-resolved ${cmp.regressedIds.length} task(s) the scaffold ` +
        `resolved: ${cmp.regressedIds.join(', ')}. ${sg.significant ? 'Significant — treat as a ratchet bug and read those trajectories before defaulting it on.' : 'Not statistically resolvable at this n, but read those trajectories anyway.'}`,
    );
  } else {
    lines.push('');
    lines.push('> ✓ Do-no-harm: the ratchet un-resolved nothing the scaffold had resolved.');
  }
  return lines.join('\n');
}
