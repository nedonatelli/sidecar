# SWE-bench Lite — system-level ablation (Phase 2)

The flagship benchmark ([ADR-006](../../docs/adr/006-external-benchmarks.md)). A
**system-level** measure: the whole agent (SideCar's loop + a model + a real
repo) resolving real GitHub issues. The headline is an **ablation** — the same
model run with the scaffolding harness **on vs off** — because that delta is the
number a bare agent-wrapper (Cline-likes that assume a capable cloud model)
cannot produce.

## Architecture: we generate predictions, the official harness scores them

SWE-bench scoring means applying the agent's patch and running the repo's
`FAIL_TO_PASS` + `PASS_TO_PASS` tests in that task's environment — which the
official `swebench` package does in per-task Docker images. We **do not**
reimplement that (it would be both wrong and enormous). Instead:

```
bench/swe/  →  predictions JSONL (per arm)  →  official swebench harness (Docker)  →  resolved report  →  bench/swe ablation
   ours                ours                          theirs                              theirs               ours
```

This is the standard, reproducible way everyone reports SWE-bench, and it means
our code is the part that's actually ours: driving the loop on/off and computing
the lift.

## The two arms

`bench/swe/arms.ts` defines them with real `SideCarConfig` keys:

- **scaffold-on** — completion gate + auto-fix + impact/numerical gates + adaptive
  intensity + the keep-best ratchet, exactly as the product ships them. (The
  ratchet has been default-on since v0.118; the arm has carried it explicitly
  since 2026-09-13 — see _Harness corrections_ below.)
- **scaffold-off** — bare loop: every verification scaffold disabled.
- **scaffold-on-noratchet** — scaffold-on with the ratchet off: the ratchet's
  counterfactual. `scaffold-on-ratchet` still parses but is now an alias of
  `scaffold-on`.

> The zero-token **deterministic control** (cycle detection, burst cap,
> write/rewrite-thrash defenses, syntax-gate detection) is not an arm override,
> so **both** arms share it. The ablation isolates the _verification_
> scaffolding — the part that spends tokens — holding the free control flow
> constant.
>
> Shared doesn't mean on. `SIDECAR_DISABLE_CYCLE_DETECTION=true` turns off
> cycle detection **and the burst cap**, and `SIDECAR_DISABLE_CIRCUIT_BREAKER=true`
> turns off the circuit breaker, in both arms. The SWE cell runners used for the
> canaries set both, so those numbers describe a loop with none of the three.
> Each run's `run.manifest.json` records them as `cycleDetectionDisabled`,
> `burstCapDisabled` and `circuitBreakerDisabled`. State them with any reported
> number (#365).

## Run protocol

**1. Get the dataset.** Export `SWE-bench/SWE-bench_Lite` (HuggingFace) to JSON
or JSONL at `$SIDECAR_SWE_DATA`. The checked-in canary set
(`bench/swe/data/canary.jsonl`, 50 tasks) is drawn from Lite, and every scoring
run to date has used the 300-instance Lite split — score against another split
and the harness will not find these instance ids.

**2. Generate predictions** (this repo, needs Ollama + the repos cloneable):

```bash
SIDECAR_SWE_DATA=/path/to/swe_lite.jsonl \
SIDECAR_SWE_N=50 \
SIDECAR_SWE_MODEL=gemma4:e4b \
SIDECAR_SWE_OUT=/path/to/out \
npm run bench:swe:predict
# → out/preds.scaffold-on.jsonl  +  out/preds.scaffold-off.jsonl
```

For the **three-arm campaign** (isolates the keep-best ratchet — the v0.118
do-no-harm + over-engineering measurement), add the ratchet's counterfactual:

```bash
SIDECAR_SWE_ARMS=scaffold-off,scaffold-on,scaffold-on-noratchet
# → also writes out/preds.scaffold-on-noratchet.jsonl; predictions.meta.jsonl
#   records ratchetReverted per run where the ratchet is on (the ♻️ revert marker)
```

Every run uses the iteration ceiling the product gives the model (150 for the
strong tier, 50 otherwise, resolved by `iterationCeiling.ts` and applied to
every arm alike; `SIDECAR_SWE_MAX_ITERS` overrides) with thinking on. Before any matrix, diff the
harness defaults against `package.json` — two of the corrections below were
configs nobody shipped.

**Budget experiments.** `SIDECAR_SWE_TOOL_BUDGETS=run_command=6,grep=6` sets those
tools' per-session budgets for every arm alike, through the product's
`scaffolding.overrides.toolBudgets`. Use it when an experiment is about behaviour
after a refusal. At the shipped budgets only about 3% of gemma4:e4b canary runs
hit one, too few to compare. The manifest records it as `toolBudgetOverrides`,
so a run under it is never read as a shipped-settings result.

**Size the per-task timeout to the model.** `SIDECAR_SWE_TASK_TIMEOUT` (default
600000 ms, 10 min) also caps each task. For the iteration ceiling to be the limit
that decides a run, the timeout has to allow `seconds per turn × iterations`: a
model at 40–70 s a turn needs about 60 min for 50 iterations. The nemotron-3-super
overnight queue (2026-10-21) ran with 19 min, and 2 of its 4 model-engaged runs
were cut off at 15–16 turns. A timed-out run is labelled `harness-timeout`, on the
console too (#308), and the ablation report counts these per arm and warns when
time was the binding limit (#293).

**A harness timeout stays in the capability denominator** (decided on #308). It
scores as unresolved, like any other failure: a model too slow to finish within
the budget is a real cost to a user, so excluding it would flatter slow models.
Only `infra` failures leave the denominator (`isInfraFailure`). A timeout with no
tool calls is infra by the zero-tool-calls rule, since the model never answered.
Read timeout-heavy results with the per-arm timeout count beside them, and size
`SIDECAR_SWE_TASK_TIMEOUT` before comparing models of different speeds.

**Resume a stopped run task by task.** `SIDECAR_SWE_RESUME=1` reruns into the same
`SIDECAR_SWE_OUT` and keeps every row already in its `predictions.meta.jsonl`, so a crash
or a machine restart costs only the task in flight. A row is rerun instead of kept when
`isInfraFailure` would leave it out of the denominator, or it ran across a host suspend;
those rows move to `predictions.meta.superseded.jsonl`. A per-task timeout is kept. The
earlier `run.manifest.json` is renamed `run.manifest.<ms>.json`, and the new one records
`resumedRows`. Without the flag a run starts over and truncates the file, as before. Keep
the same data, `SIDECAR_SWE_N`, repos and bundle commit when resuming: rows outside the new
slice are ignored, and kept rows came from the earlier code.

**3. Score each arm with the official harness** (Docker; on a Docker-capable
machine):

```bash
pip install swebench
python -m swebench.harness.run_evaluation \
  --dataset_name SWE-bench/SWE-bench_Lite \
  --predictions_path out/preds.scaffold-on.jsonl \
  --run_id sidecar-on --max_workers 4
# repeat with preds.scaffold-off.jsonl → run_id sidecar-off
# (three-arm: also preds.scaffold-on-noratchet.jsonl → run_id sidecar-noratchet)
```

> **Preflight the scorer first, and score from Linux or WSL.** A score only
> means something on an instance whose image can score a patch at all.
> `scorer_preflight.py run` checks each instance and caches the result per image ID:
>
> - the environment activates;
> - the project imports;
> - the gold test patch applies;
> - unpatched code fails at least one F2P test;
> - gold resolves.
>
> `gate` then refuses a predictions file containing any instance that failed.
> `local/score_local.sh` and `cloud/run_campaign.sh` run both for you;
> `SWE_PREFLIGHT=warn` scores anyway, and `SWE_PREFLIGHT=off` skips the check.
>
> ```bash
> python bench/swe/scorer_preflight.py run --reuse --instances ids.txt
> python bench/swe/scorer_preflight.py gate --predictions out/preds.scaffold-on.jsonl
> ```
>
> The script refuses Windows-native Python. There, the harness writes `eval.sh`
> with CRLF, so every instance's setup fails inside the container, and the
> failures read as "unresolved" (#338). Labels that are only partly right appear
> as warnings rather than failures: F2P tests that already pass unpatched, and
> P2P tests that fail unpatched (a mislabel, or a flaky test).

> **Dataset namespace matters.** `swebench` 5.x requires `image`, `eval_script`,
> `log_parser` and `eval_type` on each instance. The classic
> `princeton-nlp/*` mirrors carry none of them and fail with a bare
> `KeyError: 'image'` _after_ downloading the split, which reads like a corrupt
> download rather than a wrong dataset. Use the `SWE-bench/` namespace.
>
> **Apple Silicon.** The eval images are `swebench/sweb.eval.x86_64.*`, so an
> arm64 Mac needs amd64 emulation. `colima start --vm-type vz --vz-rosetta`
> provides it; verify with
> `docker run --rm --platform linux/amd64 alpine uname -m` before a long run.

**4. Compute the ablation** from the two resolved reports the harness wrote:

```bash
SIDECAR_SWE_DATA=/path/to/swe_lite.jsonl \
SIDECAR_SWE_RESOLVED_ON=on.report.json \
SIDECAR_SWE_RESOLVED_OFF=off.report.json \
SIDECAR_SWE_PREDS=out \
npm run bench:swe:ablate
# → the lift report (resolve% on/off, lift, rescued/regressed tasks, latency cost)
```

Three-arm: add `SIDECAR_SWE_RESOLVED_RATCHET=ratchet.report.json` and the report
gains a keep-best section — resolve delta with McNemar (do-no-harm: `regressed`
must be empty/insignificant), the **over-engineering rate** (mean patch bytes on
unresolved tasks, on vs ratchet — the behavioral signal that IS measurable at
small n), and the ratchet's revert rate. This is the Prove-or-Prune evidence
gate for defaulting `sidecar.scaffolding.keepBest` on.

## Reproducibility envelope

Per ADR-006, every reported number carries: model + **quantization**, context
cap (32K local), the exact `SIDECAR_SWE_N` slice (deterministic — sorted by
`instance_id`), max agent iterations, and the `swebench` harness version.
Expect a small local model to land in low single-to-low-double digits absolute —
**the headline is the lift, framed weight-class-relative, not the raw rate.**

## Status

**Latest result (2026-10-21, Haiku 4.5, 50-task canary, shipped defaults):**
30/50 at a 97.0% cache hit rate, $0.80 per resolved task, against Claude Code's
30/50 at $0.65. See [`results/2026-10-21-haiku45-shipped/`](results/2026-10-21-haiku45-shipped/README.md);
the three-agent comparison that led to these defaults is in
[`results/2026-10-20-haiku45/`](results/2026-10-20-haiku45/README.md).

The portable core (loader, sampling, official-format prediction emission, arm
config, ablation math, report) is built and unit-tested. The live
prediction-generation driver lives in `tests/llm-eval/swe.eval.ts` (it needs the
agent loop, so it sits with the other src-importing eval drivers).

**Prediction generation is validated end-to-end on real data** — a 1-task
smoke run (`astropy__astropy-7166`, gemma4:e4b, both arms) cloned the repo at the
base commit, ran the loop under each arm's config, captured the diff, and wrote
valid official-format predictions. So the driver works on a non-Docker machine
(Ollama + git is enough). **Scoring** a single light pure-Python task can also be
done host-locally by hand (see the worked example below). Scoring
**reproducibly** requires Docker + the `swebench` package: the 50-task canary is
scored that way routinely (official harness under WSL; per-instance
`report.json` with the F2P/P2P lists), the full 300-instance Lite split has not
been.

> **The iteration budget is the shipped ceiling, 50.** A small local model
> spends many iterations just _locating_ the file in a large repo, and until
> 2026-09-13 the harness default was 30 (`SIDECAR_SWE_MAX_ITERS` overrides
> either way). Expect empty/wrong patches often: a bare small model resolves
> little of Lite absolutely — the headline is the on/off **lift**, not the raw
> rate.

### Harness corrections (2026-09-13) — which prior numbers carry an asterisk

Three defaults in the driver measured a configuration the product never shipped.
All are fixed on `main`; numbers recorded before the fix are not comparable to
numbers after it, and are not restated here.

| Correction                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Wrong until         | Runs affected                                                                                                                                                                                                                                                  |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Iteration ceiling 30 → 50** (PR #63). The driver's `SIDECAR_SWE_MAX_ITERS` default was 30; the product's `sidecar.agent.maxIterations` ships 50. Localization-bound tasks were cut off at 60% of the budget the user gets.                                                                                                                                                                                                                                                                                                                 | 2026-09-13          | Every run that did not set `SIDECAR_SWE_MAX_ITERS` — including the worked example below (explicitly 30) and the N=20 slice it cites.                                                                                                                           |
| **Keep-best ratchet ON in `scaffold-on`** (PR #68). The ratchet shipped default-on in v0.118 (2026-07-09), but `scaffold-on` was defined without it so a separate `scaffold-on-ratchet` arm could isolate it: unset (inheriting the run's config) until 2026-08-06, then explicitly pinned OFF. So "scaffold-on" measured a harness nobody ran, missing the one mechanism (retry without keeping a regression) whose absence explained the harm seen in four matrices.                                                                       | v0.118 → 2026-09-13 | Every `scaffold-on` number from that window, including the worked example below. The v0.118 150-run campaign stays valid as a ratchet isolation: its `scaffold-on` is today's `scaffold-on-noratchet`, and its `scaffold-on-ratchet` is today's `scaffold-on`. |
| **Iteration ceiling follows the tier** (#237 follow-up). #237 made the product's default ceiling 150 for strong models, applied only when the caller passes none, but the driver always passed `SIDECAR_SWE_MAX_ITERS ?? 50`, and `run_local.sh` defaulted `MAX_ITERS` to 50 (`cloud/run_campaign.sh` to 30). The driver now resolves the product's ceiling for the model and passes the same value to both arms: the scaffold-off arm disables adaptive scaffolding, so leaving it to the loop would have given the arms different budgets. | #237 → this fix     | Any strong-model run after #237 that did not set `SIDECAR_SWE_MAX_ITERS`. The 2026-10-20 Haiku runs predate #237 and set their ceilings explicitly.                                                                                                            |

Two related traps, recorded so they are not re-learned: gate firings are
counted from the loop's own lines in `trajectory.*.log` (`Red-check gate
fired`, `Completion gate fired/exhausted`, `Keep-best ratchet armed/kept/revert`),
never from the model-facing markers; and an intervention that never fired is a
null result about the trigger, not about the intervention.

### Worked example (pass@5, scored host-locally without Docker)

`pallets__flask-5014` ("require a non-empty Blueprint name"), gemma4:e4b @ Q4_K_M,
30 iterations, **5 runs per arm**, each scored by hand in a venv (the scorer
discriminates: the gold patch resolves 60/60, base fails the FAIL_TO_PASS):

| Arm                        | resolved  |
| -------------------------- | --------- |
| scaffold-off (bare loop)   | **4 / 5** |
| scaffold-on (full harness) | **1 / 5** |

**On this task the harness is net-negative.** The bare loop reliably makes the
clean 3-line fix; the scaffolded arm — gate demanding
tests — over-engineers, writes a large patch, and breaks itself (IndentationError,
test churn). Individual runs flip wildly (in one earlier sample off _deleted_
`super().__init__()` and on landed the correct fix — the exact opposite), which is
the whole point: **at one run per arm the verdict is dominated by nondeterminism,
not by the scaffolding.** Only pass@k reveals the real picture.

The honest reading: **scaffolding value is task-difficulty-dependent** — it rescues
_hard_ tasks where the bare loop bails (in the N=20 slice, scaffold-on produced
patches on tasks scaffold-off gave up on) and can _over-engineer easy_ ones like
this. A headline lift number needs a difficulty-spanning task set × pass@k, not one
easy task. What this example _does_ prove: the whole pipeline (drive on/off → patch
→ host-score → verdict) works end-to-end on real data with no Docker.

Two harness fixes were required to get here: pointing the agent's fs tools at the
clone via `mountWorkspaceRoot` (the mock's `read_file` otherwise returns a 63-byte
stub), and a keyword retrieval block so the agent starts oriented.

## Files

- `types.ts` — task / prediction / ablation model
- `loader.ts` — SWE-bench Lite parsing + deterministic sampling
- `arms.ts` — scaffold-on / scaffold-off config (real `SideCarConfig` keys)
- `predictions.ts` — official `swebench` JSONL emission + resolved-report parsing
- `ablation.ts` — lift / rescued / regressed / latency math
- `runner.ts` — DI prediction pipeline (replay-testable, no git/Docker/model)
- `report.ts` — the ablation report
- `*.test.ts` — unit tests (run in the normal `npm test`)
- `../../tests/llm-eval/swe.eval.ts` — the live driver
- `local/run_local.sh` — predict + score + ablate on a Mac (Ollama, or a cloud API with `PROVIDER`)
- `local/score_local.sh` — the official scorer in local Docker, for any agent's predictions
- `baselines/` — reference agents (Claude Code headless, mini-SWE-agent) on the same tasks
- `analysis/compare_agents.py` — resolve rates, paired McNemar, per-repo, and trajectory telemetry across agents
- `results/` — committed results of finished campaigns; trajectories live in release assets
