// ---------------------------------------------------------------------------
// SWE-bench ablation math.
//
// Given the task list, the per-arm predictions (for latency + empty-patch
// counts), and the two resolved-id sets the official harness returned, compute
// the flagship number: how much the scaffolding harness lifts resolve rate, what
// it rescued, what it regressed, and what it cost in latency.
// ---------------------------------------------------------------------------

import type { AblationReport, ArmName, ArmReport, SwePrediction, SweTask } from './types.js';
import { wilsonInterval, mcnemarExactP, pairedDiffCI } from './stats.js';
import { isInfraFailure as sharedIsInfraFailure } from './failureClassification.js';

/**
 * A prediction is an INFRASTRUCTURE failure when its empty result reflects the
 * harness or backend breaking, not the model failing the task. Two ways in:
 *
 *   - the agent issued zero tool calls, so the run never engaged the repo
 *     (model-request timeout / stall — ported from agentHarness's
 *     hasModelContent guard), or
 *   - it engaged and THEN the backend dropped, recorded in `failureReason`.
 *
 * The second case is why this delegates rather than keeping the old inline
 * one-liner: the zero-toolCalls test only caught runs that never started, and
 * arms observed 2026-08-18 did 6 and 8 turns of real work before a `fetch
 * failed`, scoring as capability failures. That bias is not random — longer runs
 * have more exposure to aborts, so it fell on whichever arm did the most work.
 *
 * A salvaged patch always counts, even after an infra failure: the model
 * produced real work, and keeping it is what makes a failed run debuggable.
 *
 * `toolCalls` is undefined on predictions written before the field existed;
 * those default to non-infra so old runs are unaffected.
 */
function isInfraFailure(p: SwePrediction): boolean {
  return sharedIsInfraFailure({
    failureReason: p.failureReason ?? null,
    toolCalls: p.toolCalls ?? 1,
    model_patch: p.model_patch.trim(),
  });
}

/**
 * A run the per-task timer ended: labelled `harness-timeout` (#271), or, in
 * predictions written before that label, a `per-task timeout` failure reason.
 */
export function endedOnTimeout(p: Pick<SwePrediction, 'terminationBucket' | 'failureReason'>): boolean {
  return p.terminationBucket === 'harness-timeout' || (p.failureReason ?? '').includes('per-task timeout');
}

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function armReport(arm: ArmName, tasks: SweTask[], predictions: SwePrediction[], resolved: Set<string>): ArmReport {
  const taskIds = new Set(tasks.map((t) => t.instance_id));
  const scored = predictions.filter((p) => p.arm === arm && taskIds.has(p.instance_id));
  const ids = tasks.map((t) => t.instance_id);
  const resolvedIds = ids.filter((id) => resolved.has(id));
  const mean = (xs: number[]): number => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : 0);
  // The agent's time: setup (index build, venv) lands on one arm (#573).
  const meanDurationMs = mean(scored.map((p) => p.durationMs - (p.setupMs ?? 0)));
  const meanTurns = mean(scored.map((p) => p.turns ?? 0));
  const meanScaffoldInterventions = mean(scored.map((p) => p.scaffoldInterventions ?? 0));
  // Cost (#261): only runs that carry a price. Older meta files and local
  // models have none, so the arm reports null rather than a misleading $0.
  const priced = scored.map((p) => p.costUsd).filter((c): c is number => typeof c === 'number');
  const totalCost = priced.reduce((s, c) => s + c, 0);
  return {
    arm,
    resolved: resolvedIds.length,
    total: tasks.length,
    resolveRate: tasks.length ? resolvedIds.length / tasks.length : 0,
    meanDurationMs,
    meanTurns,
    meanScaffoldInterventions,
    resolvedIds,
    // Empty patches among SCORED tasks only — genuine "agent worked but produced
    // no diff", with infra stalls already excluded (they're not in `tasks`).
    emptyPatches: scored.filter((p) => p.model_patch.trim() === '').length,
    // Stall count over the full arm, for reporting how much was excluded.
    infraFailures: predictions.filter((p) => p.arm === arm && isInfraFailure(p)).length,
    meanCostUsd: priced.length ? totalCost / priced.length : null,
    costPerResolvedUsd: priced.length && resolvedIds.length ? totalCost / resolvedIds.length : null,
    timedOut: scored.filter(endedOnTimeout).length,
    medianTurnsTimedOut: median(scored.filter(endedOnTimeout).map((p) => p.turns ?? 0)),
  };
}

export function computeAblation(
  tasks: SweTask[],
  predictions: SwePrediction[],
  resolvedOn: Set<string>,
  resolvedOff: Set<string>,
): AblationReport {
  // Exclude tasks where EITHER arm was an infra failure (stall / request
  // timeout): a paired comparison can only compare tasks both arms actually
  // attempted. Scoring a stalled run as a loss would attribute a harness hang
  // to the model or the scaffold — the exact bug this guards against.
  const onById = new Map(predictions.filter((p) => p.arm === 'scaffold-on').map((p) => [p.instance_id, p]));
  const offById = new Map(predictions.filter((p) => p.arm === 'scaffold-off').map((p) => [p.instance_id, p]));
  const infraExcludedIds = tasks
    .map((t) => t.instance_id)
    .filter((id) => {
      const a = onById.get(id);
      const b = offById.get(id);
      return (a !== undefined && isInfraFailure(a)) || (b !== undefined && isInfraFailure(b));
    });
  // A task with no row in one arm (a prepStop break, a killed run, a cell cut
  // between its arms) was scored as unresolved there, so a task cut between its
  // two arms counted as rescued or regressed (#573). Only tasks both arms ran
  // are compared; the rest are reported.
  const unpairedIds = tasks
    .map((t) => t.instance_id)
    .filter((id) => !infraExcludedIds.includes(id) && (!onById.has(id) || !offById.has(id)));
  const excluded = new Set([...infraExcludedIds, ...unpairedIds]);
  const keptTasks = tasks.filter((t) => !excluded.has(t.instance_id));

  const on = armReport('scaffold-on', keptTasks, predictions, resolvedOn);
  const off = armReport('scaffold-off', keptTasks, predictions, resolvedOff);
  const onSet = new Set(on.resolvedIds);
  const offSet = new Set(off.resolvedIds);
  const rescuedIds = on.resolvedIds.filter((id) => !offSet.has(id));
  const regressedIds = off.resolvedIds.filter((id) => !onSet.has(id));

  // Paired significance over the SURVIVING tasks: the only pairs that carry
  // effect information are the discordant ones (rescued vs regressed). McNemar
  // exact + Wilson/paired CIs so the lift is reported WITH its uncertainty.
  const rescued = rescuedIds.length;
  const regressed = regressedIds.length;
  const pValue = mcnemarExactP(rescued, regressed);
  const onCI = wilsonInterval(on.resolved, on.total);
  const offCI = wilsonInterval(off.resolved, off.total);
  const liftCI = pairedDiffCI(rescued, regressed, keptTasks.length);

  return {
    on,
    off,
    liftPct: on.resolveRate - off.resolveRate,
    rescuedIds,
    regressedIds,
    latencyDeltaMs: on.meanDurationMs - off.meanDurationMs,
    infraExcludedIds,
    unpairedIds,
    significance: {
      rescued,
      regressed,
      discordant: rescued + regressed,
      pValue,
      significant: pValue < 0.05,
      onCI: [onCI.low, onCI.high],
      offCI: [offCI.low, offCI.high],
      liftCI: [liftCI.low, liftCI.high],
    },
  };
}

// ---------------------------------------------------------------------------
// Third arm: scaffold-on-ratchet vs scaffold-on (keep-best do-no-harm probe).
// ---------------------------------------------------------------------------

/**
 * Comparison of the `scaffold-on-ratchet` arm against the established
 * `scaffold-on` arm. Two questions, two kinds of evidence:
 *
 * 1. Do-no-harm on RESOLVE: the ratchet must not un-resolve tasks the
 *    scaffold resolved (paired McNemar, same honesty rules as the main
 *    ablation — `regressedIds` non-empty and significant would be a
 *    ratchet bug).
 * 2. Over-engineering rate: mean patch bytes on UNRESOLVED tasks — bytes
 *    spent with no pass-signal gain. This is the metric the ratchet exists
 *    to push toward the bare-arm level (proxy for "scaffold-added bytes";
 *    the true scaffold-tail delta isn't recoverable from the final patch).
 */
export interface RatchetComparison {
  ratchet: ArmReport;
  on: ArmReport;
  /** ratchet resolveRate − on resolveRate. */
  resolveDeltaPct: number;
  /** Resolved by ratchet but not by scaffold-on. */
  rescuedIds: string[];
  /** Resolved by scaffold-on but not by ratchet — do-no-harm violations. */
  regressedIds: string[];
  significance: AblationReport['significance'];
  /** Mean final-patch bytes across ALL tasks, per arm. */
  meanPatchBytesOn: number;
  meanPatchBytesRatchet: number;
  /** Mean final-patch bytes on tasks the arm did NOT resolve — the
   *  over-engineering rate (growth with zero pass-signal gain). */
  meanUnresolvedPatchBytesOn: number;
  meanUnresolvedPatchBytesRatchet: number;
  /** Fraction of ratchet-arm runs where the ratchet actually reverted
   *  (from the ♻️ marker; 0 when no run carried the field). */
  revertRate: number;
}

function meanPatchBytes(preds: SwePrediction[], onlyUnresolvedIn?: Set<string>): number {
  const pool = onlyUnresolvedIn ? preds.filter((p) => !onlyUnresolvedIn.has(p.instance_id)) : preds;
  if (pool.length === 0) return 0;
  return pool.reduce((s, p) => s + p.model_patch.length, 0) / pool.length;
}

export function computeRatchetComparison(
  tasks: SweTask[],
  predictions: SwePrediction[],
  resolvedRatchet: Set<string>,
  resolvedOn: Set<string>,
): RatchetComparison {
  const ratchet = armReport('scaffold-on-ratchet', tasks, predictions, resolvedRatchet);
  const on = armReport('scaffold-on', tasks, predictions, resolvedOn);
  const ratchetSet = new Set(ratchet.resolvedIds);
  const onSet = new Set(on.resolvedIds);
  const rescuedIds = ratchet.resolvedIds.filter((id) => !onSet.has(id));
  const regressedIds = on.resolvedIds.filter((id) => !ratchetSet.has(id));

  const rescued = rescuedIds.length;
  const regressed = regressedIds.length;
  const pValue = mcnemarExactP(rescued, regressed);
  const ratchetCI = wilsonInterval(ratchet.resolved, ratchet.total);
  const onCI = wilsonInterval(on.resolved, on.total);
  const deltaCI = pairedDiffCI(rescued, regressed, tasks.length);

  const ratchetPreds = predictions.filter((p) => p.arm === 'scaffold-on-ratchet');
  const onPreds = predictions.filter((p) => p.arm === 'scaffold-on');
  const reverted = ratchetPreds.filter((p) => p.ratchetReverted === true).length;

  return {
    ratchet,
    on,
    resolveDeltaPct: ratchet.resolveRate - on.resolveRate,
    rescuedIds,
    regressedIds,
    significance: {
      rescued,
      regressed,
      discordant: rescued + regressed,
      pValue,
      significant: pValue < 0.05,
      onCI: [ratchetCI.low, ratchetCI.high],
      offCI: [onCI.low, onCI.high],
      liftCI: [deltaCI.low, deltaCI.high],
    },
    meanPatchBytesOn: meanPatchBytes(onPreds),
    meanPatchBytesRatchet: meanPatchBytes(ratchetPreds),
    meanUnresolvedPatchBytesOn: meanPatchBytes(onPreds, onSet),
    meanUnresolvedPatchBytesRatchet: meanPatchBytes(ratchetPreds, ratchetSet),
    revertRate: ratchetPreds.length ? reverted / ratchetPreds.length : 0,
  };
}
