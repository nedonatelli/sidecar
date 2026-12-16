import { describe, it, expect } from 'vitest';
import { computeAblation, computeRatchetComparison } from './ablation.js';
import { formatAblationReport } from './report.js';
import type { SwePrediction, SweTask } from './types.js';

const tasks: SweTask[] = [
  { instance_id: 't1', repo: 'r/x', base_commit: 'c', problem_statement: 'p', fail_to_pass: [], pass_to_pass: [] },
  { instance_id: 't2', repo: 'r/x', base_commit: 'c', problem_statement: 'p', fail_to_pass: [], pass_to_pass: [] },
  { instance_id: 't3', repo: 'r/x', base_commit: 'c', problem_statement: 'p', fail_to_pass: [], pass_to_pass: [] },
];

const predictions: SwePrediction[] = [
  { instance_id: 't1', arm: 'scaffold-on', model_patch: 'd', durationMs: 2000 },
  { instance_id: 't1', arm: 'scaffold-off', model_patch: 'd', durationMs: 1000 },
  { instance_id: 't2', arm: 'scaffold-on', model_patch: 'd', durationMs: 2000 },
  { instance_id: 't2', arm: 'scaffold-off', model_patch: '', durationMs: 1000 },
  { instance_id: 't3', arm: 'scaffold-on', model_patch: 'd', durationMs: 2000 },
  { instance_id: 't3', arm: 'scaffold-off', model_patch: 'd', durationMs: 1000 },
];

describe('computeAblation', () => {
  // on resolves {t1, t2}; off resolves {t1, t3}
  const report = computeAblation(tasks, predictions, new Set(['t1', 't2']), new Set(['t1', 't3']));

  it('computes per-arm resolve rates', () => {
    expect(report.on.resolveRate).toBeCloseTo(2 / 3, 5);
    expect(report.off.resolveRate).toBeCloseTo(2 / 3, 5);
  });

  it('headline lift is the resolve-rate delta', () => {
    expect(report.liftPct).toBeCloseTo(0, 5);
  });

  it('identifies what the harness rescued vs regressed', () => {
    expect(report.rescuedIds).toEqual(['t2']); // resolved only with scaffolding
    expect(report.regressedIds).toEqual(['t3']); // resolved only without
  });

  it('counts empty patches per arm', () => {
    expect(report.on.emptyPatches).toBe(0);
    expect(report.off.emptyPatches).toBe(1); // t2 off produced no patch
  });

  it('computes the latency cost of the harness', () => {
    expect(report.latencyDeltaMs).toBeCloseTo(1000, 5); // 2000 mean on − 1000 mean off
  });

  it('does not exclude legacy empties (undefined toolCalls) as infra', () => {
    // t2 off is empty but toolCalls is undefined (pre-field run): a genuine
    // empty, not a stall — must stay counted, all 3 tasks scored.
    expect(report.infraExcludedIds).toEqual([]);
    expect(report.on.total).toBe(3);
  });

  it('reports no cost when the runs carry none (older meta files, local models)', () => {
    expect(report.on.meanCostUsd).toBeNull();
    expect(report.on.costPerResolvedUsd).toBeNull();
  });
});

describe('computeAblation — cost per run and per resolved task (#261)', () => {
  const priced: SwePrediction[] = predictions.map((p) => ({
    ...p,
    costUsd: p.arm === 'scaffold-on' ? 0.3 : p.instance_id === 't2' ? null : 0.2,
  }));
  const report = computeAblation(tasks, priced, new Set(['t1', 't2']), new Set(['t1', 't3']));

  it('mean cost is over the priced runs only', () => {
    expect(report.on.meanCostUsd).toBeCloseTo(0.3, 9);
    expect(report.off.meanCostUsd).toBeCloseTo(0.2, 9); // t2's unpriced run is left out, not counted as $0
  });

  it('cost per resolved task is the total priced cost over resolved tasks', () => {
    expect(report.on.costPerResolvedUsd).toBeCloseTo(0.9 / 2, 9);
    expect(report.off.costPerResolvedUsd).toBeCloseTo(0.4 / 2, 9);
  });

  it('ablation.md shows both, and an em dash for an arm with no price', () => {
    const env = {
      model: 'claude-haiku-4-5',
      quantization: 'n/a',
      backend: 'anthropic',
      contextTokens: 200_000,
      dataset: 'canary',
      taskCount: 3,
      maxIterations: 150,
      swebenchHarnessVersion: '5.0.2',
    };
    const md = formatAblationReport(report, env);
    expect(md).toContain('| Mean cost | Cost / resolved |');
    expect(md).toMatch(/\| scaffold-on \|.*\| \$0\.300 \| \$0\.450 \|/);
    const unpriced = formatAblationReport(computeAblation(tasks, predictions, new Set(['t1']), new Set(['t1'])), env);
    expect(unpriced).toMatch(/\| scaffold-on \|.*\| — \| — \|/);
  });
});

describe('computeAblation — infra-failure exclusion', () => {
  // t2's scaffold-on run stalled: zero tool calls + empty patch (a model-request
  // timeout / hang, not a capability failure). It must be dropped from BOTH arms
  // so a harness hang is never scored as the model or the scaffold failing.
  const withStall: SwePrediction[] = [
    { instance_id: 't1', arm: 'scaffold-on', model_patch: 'd', durationMs: 2000, toolCalls: 9 },
    { instance_id: 't1', arm: 'scaffold-off', model_patch: 'd', durationMs: 1000, toolCalls: 7 },
    { instance_id: 't2', arm: 'scaffold-on', model_patch: '', durationMs: 300000, toolCalls: 0 },
    { instance_id: 't2', arm: 'scaffold-off', model_patch: 'd', durationMs: 1000, toolCalls: 5 },
    { instance_id: 't3', arm: 'scaffold-on', model_patch: 'd', durationMs: 2000, toolCalls: 6 },
    { instance_id: 't3', arm: 'scaffold-off', model_patch: 'd', durationMs: 1000, toolCalls: 4 },
  ];
  // Only the scored tasks (t1, t3) appear in the resolved sets.
  const report = computeAblation(tasks, withStall, new Set(['t1', 't3']), new Set(['t1']));

  it('excludes the stalled task from the paired comparison', () => {
    expect(report.infraExcludedIds).toEqual(['t2']);
    expect(report.on.total).toBe(2); // t1, t3 only
    expect(report.off.total).toBe(2);
  });

  it('reports the per-arm stall count', () => {
    expect(report.on.infraFailures).toBe(1); // t2 on stalled
    expect(report.off.infraFailures).toBe(0);
  });

  // The zero-toolCalls heuristic only catches runs that never engaged. Observed
  // 2026-08-18: arms ran 6 and 8 turns of real work and THEN the backend
  // dropped, so they scored as capability failures. failureReason closes that.
  describe('mid-run infra failures (failureReason)', () => {
    const midRun: SwePrediction[] = [
      { instance_id: 't1', arm: 'scaffold-on', model_patch: 'd', durationMs: 2000, toolCalls: 9 },
      { instance_id: 't1', arm: 'scaffold-off', model_patch: 'd', durationMs: 1000, toolCalls: 7 },
      // Engaged the repo (6 tool calls), then the backend dropped mid-run.
      {
        instance_id: 't2',
        arm: 'scaffold-on',
        model_patch: '',
        durationMs: 223000,
        toolCalls: 6,
        failureReason: 'fetch failed',
      },
      { instance_id: 't2', arm: 'scaffold-off', model_patch: 'd', durationMs: 1000, toolCalls: 5 },
      { instance_id: 't3', arm: 'scaffold-on', model_patch: 'd', durationMs: 2000, toolCalls: 6 },
      { instance_id: 't3', arm: 'scaffold-off', model_patch: 'd', durationMs: 1000, toolCalls: 4 },
    ];

    it('excludes a mid-run backend drop that produced no patch', () => {
      const r = computeAblation(tasks, midRun, new Set(['t1', 't3']), new Set(['t1']));
      expect(r.infraExcludedIds).toEqual(['t2']);
      expect(r.on.infraFailures).toBe(1);
    });

    it('does NOT exclude a genuine capability failure that left no patch', () => {
      const capFail = midRun.map((p) =>
        p.instance_id === 't2' && p.arm === 'scaffold-on'
          ? { ...p, failureReason: 'edit_file failed — anchor not found' }
          : p,
      );
      const r = computeAblation(tasks, capFail, new Set(['t1', 't3']), new Set(['t1']));
      expect(r.infraExcludedIds).toEqual([]);
    });

    it('does NOT exclude an infra failure that still salvaged a patch', () => {
      const salvaged = midRun.map((p) =>
        p.instance_id === 't2' && p.arm === 'scaffold-on' ? { ...p, model_patch: 'partial diff' } : p,
      );
      const r = computeAblation(tasks, salvaged, new Set(['t1', 't3']), new Set(['t1']));
      expect(r.infraExcludedIds).toEqual([]);
    });
  });

  it('rates and empty counts ignore the excluded task', () => {
    expect(report.on.resolveRate).toBeCloseTo(1, 5); // t1, t3 both resolved on
    expect(report.off.resolveRate).toBeCloseTo(0.5, 5); // only t1 resolved off
    expect(report.on.emptyPatches).toBe(0); // the stall is not counted as an empty
  });
});

describe('computeRatchetComparison (third arm — keep-best do-no-harm)', () => {
  // Modeled on the campaign shapes: on-arm patches carry scaffold-tail bloat
  // on unresolved tasks (django-14608: 1104b with the 536b wrong tail edit);
  // the ratchet arm reverts the tail back to the pre-scaffold size (568b).
  const threeArm: SwePrediction[] = [
    // t1: both arms resolve — identical clean patch.
    { instance_id: 't1', arm: 'scaffold-on', model_patch: 'x'.repeat(400), durationMs: 2000 },
    {
      instance_id: 't1',
      arm: 'scaffold-on-ratchet',
      model_patch: 'x'.repeat(400),
      durationMs: 2100,
      ratchetReverted: false,
    },
    // t2: neither resolves — on bloats to 1104b, ratchet reverts the tail to 568b.
    { instance_id: 't2', arm: 'scaffold-on', model_patch: 'x'.repeat(1104), durationMs: 2000 },
    {
      instance_id: 't2',
      arm: 'scaffold-on-ratchet',
      model_patch: 'x'.repeat(568),
      durationMs: 2100,
      ratchetReverted: true,
    },
    // t3: neither resolves — on duplicates a broken pattern (1127b), ratchet reverts to 512b.
    { instance_id: 't3', arm: 'scaffold-on', model_patch: 'x'.repeat(1127), durationMs: 2000 },
    {
      instance_id: 't3',
      arm: 'scaffold-on-ratchet',
      model_patch: 'x'.repeat(512),
      durationMs: 2100,
      ratchetReverted: true,
    },
  ];
  const cmp = computeRatchetComparison(tasks, threeArm, new Set(['t1']), new Set(['t1']));

  it('reports the do-no-harm resolve comparison (nothing rescued, nothing regressed)', () => {
    expect(cmp.resolveDeltaPct).toBeCloseTo(0, 5);
    expect(cmp.rescuedIds).toEqual([]);
    expect(cmp.regressedIds).toEqual([]);
    expect(cmp.significance.discordant).toBe(0);
  });

  it('measures the over-engineering rate on UNRESOLVED tasks only', () => {
    // on: (1104 + 1127) / 2; ratchet: (568 + 512) / 2 — the resolved t1 is excluded.
    expect(cmp.meanUnresolvedPatchBytesOn).toBeCloseTo((1104 + 1127) / 2, 5);
    expect(cmp.meanUnresolvedPatchBytesRatchet).toBeCloseTo((568 + 512) / 2, 5);
  });

  it('reports mean patch bytes across all tasks per arm', () => {
    expect(cmp.meanPatchBytesOn).toBeCloseTo((400 + 1104 + 1127) / 3, 5);
    expect(cmp.meanPatchBytesRatchet).toBeCloseTo((400 + 568 + 512) / 3, 5);
  });

  it('computes the revert rate from the ♻️ marker field', () => {
    expect(cmp.revertRate).toBeCloseTo(2 / 3, 5);
  });

  it('flags a do-no-harm violation as regressed', () => {
    // Ratchet un-resolves t1: resolved by on, not by ratchet.
    const bad = computeRatchetComparison(tasks, threeArm, new Set<string>(), new Set(['t1']));
    expect(bad.regressedIds).toEqual(['t1']);
    expect(bad.resolveDeltaPct).toBeLessThan(0);
  });

  it('revert rate is 0 when no prediction carries the field (older meta files)', () => {
    const legacy = threeArm.map(({ ratchetReverted: _r, ...rest }) => rest as SwePrediction);
    const c = computeRatchetComparison(tasks, legacy, new Set(['t1']), new Set(['t1']));
    expect(c.revertRate).toBe(0);
  });
});

// #573 item 2: a task with no row in one arm was scored as unresolved there.
describe('computeAblation with a task missing from one arm', () => {
  // t3 ran only scaffold-on (the cell was stopped before its off arm).
  const partial = predictions.filter((p) => !(p.instance_id === 't3' && p.arm === 'scaffold-off'));
  const r = computeAblation(tasks, partial, new Set(['t1', 't3']), new Set(['t1']));

  it('compares only the tasks both arms ran, and names the rest', () => {
    expect(r.unpairedIds).toEqual(['t3']);
    expect(r.on.total).toBe(2);
    expect(r.rescuedIds).toEqual([]); // t3 would have counted as rescued
  });

  it('reports the exclusion', () => {
    const env = {
      model: 'm',
      quantization: 'n/a',
      backend: 'ollama',
      contextTokens: 1,
      dataset: 'canary',
      taskCount: 3,
      maxIterations: 150,
      swebenchHarnessVersion: '5.0.2',
    };
    expect(formatAblationReport(r, env)).toContain('1 task(s) excluded: no prediction in one arm');
  });
});

// #573 item 1: setup (index build, venv) fell on whichever arm ran a repo's
// first task, so latency compares the agent's time only.
describe('computeAblation latency excludes setup', () => {
  const withSetup = predictions.map((p) =>
    p.instance_id === 't1' && p.arm === 'scaffold-off' ? { ...p, durationMs: 61_000, setupMs: 60_000 } : p,
  );
  it('subtracts setupMs before comparing arms', () => {
    const r = computeAblation(tasks, withSetup, new Set(), new Set());
    expect(r.off.meanDurationMs).toBeCloseTo(1000, 5);
    expect(r.latencyDeltaMs).toBeCloseTo(1000, 5);
  });
});
