// ---------------------------------------------------------------------------
// SWE-bench Lite — live prediction generation driver (Phase 2).
//
// For each sampled task and each ablation arm: check the repo out at base_commit
// into a temp dir, run SideCar's agent loop autonomously against the issue with
// that arm's scaffold config, capture the unified diff as the prediction, and
// write official `swebench`-format JSONL per arm. Scoring is delegated to the
// official harness (Docker) — see bench/swe/README.md.
//
//   SIDECAR_SWE_DATA=/path/to/swe_verified.jsonl \
//   SIDECAR_SWE_N=5 SIDECAR_SWE_MODEL=gemma4:e4b SIDECAR_SWE_OUT=/path/to/out \
//   npm run bench:swe:predict
//
// Heavy + slow (real clones + a full agent run per task per arm) and cannot be
// scored without Docker, so it is gated to run only when SIDECAR_SWE_DATA is set.
// ---------------------------------------------------------------------------

import { describe, it, expect, afterEach } from 'vitest';
import { disposeAllShellSessions } from '../../src/terminal/shellSession.js';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'node:child_process';
import { normalizeOllamaHost } from '../../src/ollama/hostUrl.js';
import type { ProviderSetting } from '../../src/ollama/client.js';
import { detectProvider } from '../../src/config/settings/backends.js';
import { type AgentCallbacks, type AgentOptions } from '../../src/agent/loop.js';
import { createTurnLoopSession } from './agentTurnLoop.js';
import { circuitBreaker } from '../../src/ollama/circuitBreaker.js';
import type { ChatMessage } from '../../src/ollama/types.js';
import { ToolRuntime } from '../../src/agent/tools/runtime.js';
import { buildBaseSystemPrompt } from '../../src/webview/handlers/basePrompt.js';
import { getConfig } from '../../src/config/settings.js';
import { resolveIterationCeiling, type IterationCeiling } from '../../bench/swe/iterationCeiling.js';
import { parseToolBudgets, withToolBudgets } from '../../bench/swe/toolBudgets.js';
import { getToolDefinitionsForTier, findTool } from '../../src/agent/tools.js';
import { STABLE_TOOL_ENV, stableOutputTools } from '../../bench/swe/stableToolOutput.js';
import { isolateShellEnv, prepareScratchDir, pythonRuns } from '../../bench/swe/shellIsolation.js';
import { ShellRootGuard, shellGuardTools } from '../../bench/swe/shellGuard.js';
import { blockNetworkEnv, networkGuardTools } from '../../bench/swe/networkBlock.js';
import { loadHarnessOverrides, applyToSystemPrompt, applyToToolDefinitions } from '../../bench/swe/harnessOverrides.js';
import { mountWorkspaceRoot } from './workspaceSandbox.js';
import { parseTasks, sampleTasks } from '../../bench/swe/loader.js';
import { armConfigOverrides } from '../../bench/swe/arms.js';
import { SCAFFOLD_VERSION, describeScaffold } from '../../src/agent/scaffoldVersion.js';
import { toPredictionsJsonl } from '../../bench/swe/predictions.js';
import { classifyFailure, reasonAfterThrow } from '../../bench/swe/failureClassification.js';
import { startSuspendWatch, suspendReason } from '../../bench/swe/hostSuspend.js';
import { hideHistoryPastBase } from '../../bench/swe/hideFutureHistory.js';
import { captureDiff, snapshotShellWorkspace } from '../../bench/swe/captureDiff.js';
import type { DroppedPath, ShellChangeDrift, ShellChangeSnapshot } from '../../bench/swe/captureDiff.js';
import { wholeSuiteGuard } from '../../bench/swe/wholeSuiteGuard.js';
import { renderTestModuleHint, renderPathRunnerInstructions, runnerFamily } from '../../bench/swe/testModules.js';
import { loadOrBuildRepoIndex, retrieveContext, goldFilesInTopK } from '../../bench/swe/rag.js';
import type { SymbolEmbeddingIndex } from '../../src/config/symbolEmbeddingIndex.js';
import type { SwePrediction, SweTask, ArmName } from '../../bench/swe/types.js';
import {
  setupTaskEnv,
  isolatedHostEnv,
  loadEnvSpecs,
  defaultSweCacheDir,
  type SpecMap,
  type TaskEnv,
} from '../../bench/swe/taskEnv.js';
import { stableCloneDir } from '../../bench/swe/clonePath.js';
import { acquireCloneLock } from '../../bench/swe/cloneLock.js';
import { warmWorkingTree, warmLogLine } from '../../bench/swe/warmTree.js';
import { removeCleanFailures } from '../../bench/swe/cleanFailures.js';
import { offeredToolFinder, sweToolCatalog, SWE_EXCLUDED_TOOLS } from '../../bench/swe/toolCatalog.js';
import { unloadModelRequest, coldStartPerTask } from '../../bench/swe/modelCache.js';
import { fetchRuntimeProvenance, formatRuntimeProvenance } from '../../bench/swe/runtimeProvenance.js';
import { summarizeDecisions } from '../../src/agent/decisions.js';
import { emptyTotals, addUsage, cacheHitRate, runCostUsd } from '../../bench/swe/runCost.js';
import { contextTokensFor } from '../../bench/swe/contextTokens.js';
import { historyTokenBudget } from '../../src/config/tokenEstimation.js';
import { sweTerminationBucket } from '../../bench/swe/termination.js';
import { PrepFailureStreak } from '../../bench/swe/prepStreak.js';
import { sweepTaskSurvivors } from '../../bench/swe/survivorSweep.js';
import { missingCachedRepos, repoCacheDir, repoCacheMissMessage } from '../../bench/swe/repoCache.js';

const DATA = process.env.SIDECAR_SWE_DATA;
const N = parseInt(process.env.SIDECAR_SWE_N ?? '5', 10);
const MODEL = process.env.SIDECAR_SWE_MODEL || 'gemma4:e4b';
// Which backend the harness speaks. Never inferred from the URL: SideCarClient
// sniffs PORTS, so the second Ollama instance of every sharded matrix (:11435)
// was classified as another backend -- no seed, max_tokens 4096 -- and half of each
// paired design ran unseeded on a path nobody ships (found 2026-10-04 with a
// logging proxy). An API key means the token-authed /v1 edge, whose URL is
// meant to be sniffed; otherwise this is Ollama. SIDECAR_SWE_PROVIDER overrides.
const SWE_PROVIDER = (process.env.SIDECAR_SWE_PROVIDER ||
  (process.env.SIDECAR_SWE_API_KEY ? 'auto' : 'ollama')) as ProviderSetting;
// The per-task cold start (bench/swe/modelCache.ts) is an Ollama-native
// request, so only an Ollama backend gets it. On vLLM or another
// OpenAI-compatible server it 404'd or timed out before every task.
const SWE_HOST = normalizeOllamaHost(process.env.OLLAMA_HOST || '') || 'http://localhost:11434';
const COLD_START = coldStartPerTask(detectProvider(SWE_HOST, SWE_PROVIDER), process.env.SIDECAR_SWE_WARM_MODEL);
if (!COLD_START && process.env.SIDECAR_SWE_WARM_MODEL !== '1') {
  console.warn(
    `[swe] backend ${detectProvider(SWE_HOST, SWE_PROVIDER)} has no per-task model unload: tasks start with ` +
      `whatever prefix cache the server keeps, so same-seed runs may not reproduce`,
  );
}
const OUT = process.env.SIDECAR_SWE_OUT || path.join(os.tmpdir(), 'sidecar-swe');
const REPOS = (process.env.SIDECAR_SWE_REPOS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
// Deterministic task sharding for process-level parallelism. Each shard process
// handles tasks where (index % SHARD_COUNT === SHARD_INDEX), so N sharded
// processes cover the slice with no overlap and no shared in-process state (the
// vscode mock is a global singleton — concurrent in-process agents would stomp
// it). Default 1×0 = the whole slice, single process (unchanged behavior).
const SHARD_INDEX = parseInt(process.env.SIDECAR_SWE_SHARD_INDEX ?? '0', 10);
const SHARD_COUNT = parseInt(process.env.SIDECAR_SWE_SHARD_COUNT ?? '1', 10);
// The SHIPPED ceiling, not a harness-local one. This driver once kept its own 30
// while the product shipped 50, and every SWE matrix through 2026-09-12 ran
// under a budget nobody ships: the control arm hit the cap on 24% of tasks and
// the repro-first arm on 54%. It then pinned 50 after #237 made the product's
// default depend on the tier (150 strong), so strong models were again measured
// below what users get. resolveIterationCeiling gives the product's ceiling for
// this model, the same for every arm (see iterationCeiling.ts for why both arms
// need it explicitly). SIDECAR_SWE_MAX_ITERS overrides it for a deliberate
// budget experiment, and the manifest records which it was.
let iterationCeilingCache: IterationCeiling | undefined;
function iterationCeiling(): IterationCeiling {
  iterationCeilingCache ??= resolveIterationCeiling(
    MODEL,
    process.env.SIDECAR_SWE_MAX_ITERS,
    getConfig().scaffoldingOverrides,
  );
  return iterationCeilingCache;
}
// Per-tool budgets for a deliberate budget experiment, every arm alike, recorded
// in the manifest (bench/swe/toolBudgets.ts). Parsed at load so a typo fails
// the run before the first task.
const TOOL_BUDGETS = parseToolBudgets(process.env.SIDECAR_SWE_TOOL_BUDGETS);
const PER_TASK_MS = parseInt(process.env.SIDECAR_SWE_TASK_TIMEOUT ?? '600000', 10);
// SIDECAR_SWE_CONTEXT_TOKENS=65536 runs every arm as the product does with
// `sidecar.ollama.numCtx` at that value: Ollama loads that window, and the loop
// budgets its history for it. SIDECAR_OLLAMA_NUM_CTX alone changes only the
// window, so the loop kept planning for 131K and Ollama cut the front of the
// prompt. Unset, a per-model cap below 128 K applies the same way (contextTokensFor).
const CONTEXT_TOKENS = contextTokensFor(process.env.SIDECAR_SWE_CONTEXT_TOKENS, SWE_PROVIDER, MODEL);
if (CONTEXT_TOKENS !== null) process.env.SIDECAR_OLLAMA_NUM_CTX = String(CONTEXT_TOKENS);
// The whole run's vitest timeout. SIDECAR_SWE_TIMEOUT sets it (run_local.sh and
// run_campaign.sh pass it; it was read nowhere). Otherwise every task gets its
// agent budget plus setup slack -- clone reset, venv build, RAG index -- which
// the old N x PER_TASK_MS budget had no room for (#573).
const SETUP_SLACK_MS = 10 * 60_000;
// Experiment switch: see the armConfig construction for what it enables.
const REDCHECK_RATCHETED = process.env.SIDECAR_SWE_REDCHECK_RATCHETED === '1';
// #387: SIDECAR_SWE_SCRATCH_CLEANUP=1 or =0 forces scratch cleanup on or off in
// every arm; unset, each arm keeps its own value (on in scaffold-on, as shipped).
// Applied on top of the arm, like the switch above.
const SCRATCH_CLEANUP_ENV = process.env.SIDECAR_SWE_SCRATCH_CLEANUP;
const SCRATCH_CLEANUP: boolean | null = SCRATCH_CLEANUP_ENV === '1' ? true : SCRATCH_CLEANUP_ENV === '0' ? false : null;
// #631: SIDECAR_SWE_RUN_STATUS=1 or =0 forces run-status notes on or off in every
// arm; unset, the setting's default applies (off). Applied on top of the arm.
const RUN_STATUS_ENV = process.env.SIDECAR_SWE_RUN_STATUS;
const RUN_STATUS: boolean | null = RUN_STATUS_ENV === '1' ? true : RUN_STATUS_ENV === '0' ? false : null;
// Reproducible tool output (bench/swe/stableToolOutput.ts): pinned git dates and
// hash seed for every tool subprocess, and run-to-run volatile numbers (test
// durations, sympy's random seed) fixed in process output before the model
// sees it. Same seed + engine + code then gives the same run, so a paired A/B
// measures its treatment instead of timing noise -- 73 of 126 untouched pairs
// diverged without it. On by default; SIDECAR_SWE_STABLE_OUTPUT=0 restores the
// raw output (and a baseline comparable with cells run before 2026-10-15).
const STABLE_OUTPUT = process.env.SIDECAR_SWE_STABLE_OUTPUT !== '0';
if (STABLE_OUTPUT) Object.assign(process.env, STABLE_TOOL_ENV);
// Keep the agent's shell inside the task clone (bench/swe/shellGuard.ts, #196):
// a run_command that leaves it is moved back, with a note. On by default; a cd
// inside the clone still persists. SIDECAR_SWE_SHELL_GUARD=0 restores the
// unguarded shell (cells run before 2026-10-17).
const SHELL_GUARD = process.env.SIDECAR_SWE_SHELL_GUARD !== '0';
// The task shell gets its own TMP/TEMP/TMPDIR and HOME under OUT/scratch, and
// PYTHONNOUSERSITE=1 (bench/swe/shellIsolation.ts), so a run on somebody's
// workstation does not list their temp folder or import their user-wide
// packages. SIDECAR_SWE_ISOLATE_SHELL=0 restores the inherited environment
// (cells run before 2026-10-29).
const ISOLATE_SHELL = process.env.SIDECAR_SWE_ISOLATE_SHELL !== '0';
// #643: the task shell is kept off the internet (bench/swe/networkBlock.ts) --
// proxies pointed at a closed port, and run_command refuses a network client
// on an external URL. Without it the agent fetched the upstream fix in 42 of
// 300 Lite-300 runs. SIDECAR_SWE_NETWORK=1 restores the open shell (cells run
// before 2026-12-21).
const NETWORK_BLOCK = process.env.SIDECAR_SWE_NETWORK !== '1';
// #472: a task with no environment of its own runs in a throwaway venv over the
// host Python, so a model's pip install stays in that task. SIDECAR_SWE_ISOLATE_HOST=0
// runs it on the host Python itself (cells before 2026-11-22).
const ISOLATE_HOST = process.env.SIDECAR_SWE_ISOLATE_HOST !== '0';
// #213: path-based runners (pytest, tox, sympy bin/test) were given Django's
// dotted-label instructions, which select zero tests on them. Each runner now
// gets its own: on the e4b canary A/B (2026-10-21) the agent's test commands
// that ran zero tests fell from 26% to 5%, with outcomes null and no harm.
// SIDECAR_SWE_TEST_TARGETS=legacy restores Django's text for every runner
// (cells run before 2026-10-30).
const TEST_TARGETS = process.env.SIDECAR_SWE_TEST_TARGETS === 'legacy' ? 'legacy' : 'runner';
// #197: add files the agent changed through run_command to the patch, not only
// file-tool targets (bench/swe/captureDiff.ts, #201). Off by default so the
// change -- scratch files included -- can be A/B'd against the old capture.
const SHELL_CAPTURE = process.env.SIDECAR_SWE_SHELL_CAPTURE === '1';
// A candidate harness edit (bench/swe/harnessOverrides.ts): system-prompt and
// tool-description text from the JSON file SIDECAR_SWE_HARNESS_OVERRIDES names.
// Unset = the shipped harness. Loaded once, so a malformed file fails the run
// at startup rather than mid-matrix; the manifest records its name and hash.
const HARNESS_OVERRIDES = process.env.SIDECAR_SWE_HARNESS_OVERRIDES
  ? loadHarnessOverrides(process.env.SIDECAR_SWE_HARNESS_OVERRIDES)
  : null;
// Per-(repo,version) solve environments (uv venvs) so run_tests/run_command work
// against installed deps. Specs from the committed env-specs.json (generated from
// swebench's MAP_REPO_VERSION_TO_SPECS). Venvs cached under the env cache base.
const ENV_SPECS: SpecMap = (() => {
  try {
    return loadEnvSpecs(path.resolve('bench/swe/data/env-specs.json'));
  } catch {
    return {};
  }
})();
// Per-repo venvs: the user's cache dir by default, never os.tmpdir() -- macOS
// purges that daily, file by file, and half-deleted a cached venv (#208).
const ENV_CACHE_BASE = process.env.SIDECAR_SWE_ENV_CACHE || process.env.SIDECAR_SWE_REPO_CACHE || defaultSweCacheDir();
// Arms to run this pass. Default is the core on/off ablation; SIDECAR_SWE_ARMS
// (comma-separated) selects a decomposed set, e.g. "scaffold-off,gate-only,scaffold-on".
const VALID_ARMS: readonly ArmName[] = [
  'scaffold-on',
  'scaffold-off',
  'gate-only',
  'scaffold-on-ratchet',
  'scaffold-on-noratchet',
];
const ARMS: ArmName[] = (process.env.SIDECAR_SWE_ARMS || 'scaffold-off,scaffold-on')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
  .map((name) => {
    // `armConfigOverrides` returns SCAFFOLD_OFF from its `default` branch, so a
    // typo did not fail — it ran the BARE arm and labeled every prediction,
    // report and output file with the typo. Observed live: `SIDECAR_SWE_ARMS=
    // scaffold` produced a run reported as "scaffold" that was scaffold-off.
    if (!VALID_ARMS.includes(name as ArmName)) {
      throw new Error(`Unknown SWE arm "${name}". Valid arms: ${VALID_ARMS.join(', ')}`);
    }
    return name as ArmName;
  });
const RUN_TIMEOUT_MS = process.env.SIDECAR_SWE_TIMEOUT
  ? parseInt(process.env.SIDECAR_SWE_TIMEOUT, 10)
  : N * ARMS.length * (PER_TASK_MS + SETUP_SLACK_MS) + 60_000;

function git(args: string[], cwd?: string): string {
  return execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 }).toString();
}

// One full clone per repo, reused across tasks/arms (the deterministic slice is
// big-repo-heavy, so re-cloning per task would dominate the run). Each use does
// a pristine `reset --hard <base> && clean -fdx`, so no agent edits leak between
// tasks or arms. Cleaned up after the run.
const repoClones = new Map<string, string>();
// Release functions for the clone folders this run holds (bench/swe/cloneLock.ts).
const cloneLocks: (() => void)[] = [];
const lockedClones = new Set<string>();

function resetHardWithRetry(dir: string, baseCommit: string, attempts = 3): void {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      if (i === attempts - 1) {
        // Last chance: pull the objects down explicitly rather than relying on
        // the lazy fetch that just failed.
        try {
          git(['fetch', '--quiet', 'origin', baseCommit], dir);
        } catch {
          /* best-effort — the reset below is what actually has to succeed */
        }
      }
      git(['reset', '--hard', '--quiet', baseCommit], dir);
      return;
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

/**
 * Clone with retries. Every cell re-clones each repo (cleanupRepoClones removes
 * the clone at the end of a run), so a transient transport failure costs a
 * task: django-10914 was lost with 0 turns to `RPC failed; curl 56 schannel:
 * server closed abruptly` in the repro-first A/B. A failed clone can leave a
 * half-populated directory behind, which the next attempt would refuse, so
 * the target is cleared between attempts. Synchronous, like the reset retry:
 * this runs before the agent and blocks nothing else.
 */
function cloneWithRetry(repo: string, dir: string, attempts = 3): void {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      git(['clone', '--quiet', '--filter=blob:none', `https://github.com/${repo}.git`, dir]);
      return;
    } catch (err) {
      lastErr = err;
      console.warn(
        `[swe] clone of ${repo} failed (attempt ${i + 1}/${attempts}): ${(err as Error).message.split('\n')[0]}`,
      );
      removeCloneDir(dir);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5_000 * (i + 1));
    }
  }
  throw lastErr;
}

/** Get the repo checked out cleanly at base_commit (cached clone, hard-reset). */
function prepareRepo(task: SweTask): string {
  let dir = repoClones.get(task.repo);
  if (!dir) {
    // Egress-flaky-host support: when SIDECAR_SWE_REPO_CACHE is set, reuse a
    // pre-populated FULL clone (all blobs present, so `reset --hard <base>`
    // needs no network). Falls back to a blobless clone otherwise.
    const cacheBase = process.env.SIDECAR_SWE_REPO_CACHE;
    if (cacheBase) {
      const cached = repoCacheDir(cacheBase, task.repo);
      if (!fs.existsSync(path.join(cached, '.git'))) throw new Error(`repo cache miss for ${task.repo} at ${cached}`);
      dir = cached;
    } else {
      // Stable name, not mkdtemp: the directory becomes the agent's `root` and
      // the base prompt names it, so a random suffix made every run's turn-0
      // prompt unique and defeated the pinned seed. See bench/swe/clonePath.ts.
      dir = stableCloneDir(os.tmpdir(), task.repo);
      // A previous run's cleanup may have left this directory EMPTIED (root was
      // busy) or half-populated. Only a real .git is reusable; anything else is
      // cleared so the clone starts from nothing rather than failing on a
      // non-empty target.
      if (!fs.existsSync(path.join(dir, '.git'))) {
        // removeCloneDir, not rmSync on the root. The root can be another
        // process's cwd -- an orphaned python from a timed-out run_command in a
        // PREVIOUS cell -- and Windows then refuses to remove it even when
        // empty. A bare rmSync here threw EPERM before repoClones was set, so
        // every task on that repo failed the same way with 0 turns: four
        // matplotlib tasks lost from one A/B cell. `git clone` into an existing
        // EMPTY directory is fine, so 'emptied' is as good as 'removed'.
        if (removeCloneDir(dir) === 'failed') throw new Error(`cannot clear clone dir ${dir}`);
        cloneWithRetry(task.repo, dir);
      }
    }
    repoClones.set(task.repo, dir);
  }
  // Before the reset: a second live run on this repo would clean this tree mid-task (#573).
  if (!lockedClones.has(dir)) {
    cloneLocks.push(acquireCloneLock(dir));
    lockedClones.add(dir);
  }
  // Pristine checkout at this task's base: discard any prior arm/task edits.
  //
  // Retried, because the fallback clone is `--filter=blob:none` and therefore
  // fetches blobs LAZILY — this reset needs the network, and a transient egress
  // failure here kills the task before the agent runs at all (0 turns, empty
  // patch). Measured: 3 of 20 tasks lost this way in one run, one of them after
  // a 955s stall. An explicit fetch of the commit precedes the last attempt so a
  // retry is not just the same failing lazy fetch again.
  resetHardWithRetry(dir, task.base_commit);
  // Retried: on Windows `git clean` races a python that is still writing .pyc
  // files as the previous task's test process winds down -- `failed to remove
  // sympy/sets/handlers/__pycache__/: Directory not empty` cost sympy-21847
  // with 0 turns. The directory is removable a few seconds later.
  // Paths git names as unremovable are deleted directly first: a `nul` file from
  // a model's cmd-style `2>nul` is one git can never remove (#395).
  for (let i = 0; ; i++) {
    try {
      git(['clean', '-fdxq'], dir);
      break;
    } catch (err) {
      if (i >= 2) throw err;
      const message = (err as Error).message;
      const removed = removeCleanFailures(dir, message);
      console.warn(
        `[swe] git clean in ${dir} failed (attempt ${i + 1}/3): ${message.split('\n')[0]}` +
          (removed.length ? `; removed ${removed.join(', ')}` : ''),
      );
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3_000 * (i + 1));
    }
  }
  const head = git(['rev-parse', 'HEAD'], dir).trim();
  if (head !== task.base_commit)
    throw new Error(`checkout mismatch for ${task.instance_id}: ${head} != ${task.base_commit}`);
  // The clone still holds every later upstream commit, the fix included: no
  // ref, reflog entry or state file may lead the agent to one (#507).
  hideHistoryPastBase(dir, task.base_commit);
  // Before the agent's clock starts: otherwise its first grep can hit the 15 s
  // tool timeout on a freshly written tree, at random per arm. See warmTree.ts.
  const warm = warmWorkingTree(dir);
  (warm.outcome === 'failed' ? console.warn : console.log)(warmLogLine(task.repo, warm));
  return dir;
}

/**
 * Remove clone directories left behind by EARLIER runs.
 *
 * Per-run cleanup now disposes the shell that used to pin each directory, but
 * a killed run (Ctrl-C, a hung vitest child, a crash) never reaches its
 * `finally` at all. Without a sweep those leak forever: 167 directories and
 * several GB had accumulated over two days of measurement runs before anyone
 * looked at the temp folder.
 *
 * The age floor is the safety mechanism. A concurrent campaign's clones are
 * minutes old, so only directories untouched for hours are eligible -- this
 * sweep can never delete a live run's checkout. A failure to remove is ignored
 * for the same reason the per-run cleanup ignores one: this is disk hygiene,
 * and it must never take out the run that is starting.
 */
const STALE_CLONE_AGE_MS = 6 * 60 * 60 * 1000;

function sweepStaleClones(now: number = Date.now()): number {
  if (process.env.SIDECAR_SWE_REPO_CACHE) return 0;
  const tmp = os.tmpdir();
  let removed = 0;
  let entries: string[];
  try {
    entries = fs.readdirSync(tmp);
  } catch {
    return 0;
  }
  for (const name of entries) {
    if (!name.startsWith('swe-repo-')) continue;
    const dir = path.join(tmp, name);
    try {
      const st = fs.statSync(dir);
      if (!st.isDirectory() || now - st.mtimeMs < STALE_CLONE_AGE_MS) continue;
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
      removed++;
    } catch {
      // Still pinned, or gone already. Either way the next run tries again.
    }
  }
  if (removed > 0) console.log(`[swe] swept ${removed} stale repo clone(s) from ${tmp}`);
  return removed;
}

/**
 * Remove a clone, or failing that, empty it.
 *
 * Windows refuses `rmdir` on the clone root with EBUSY while every file inside
 * it deletes without complaint. Measured, twice, with the tree intact and 28
 * entries still present after a failed `fs.rmSync(recursive)` -- the removal
 * aborts on its FIRST operation, so nothing gets cleaned rather than
 * everything-but-the-root. The root frees the instant the test process exits,
 * and no child process survives to blame, so a directory handle is being held
 * somewhere inside this process.
 *
 * Two previous fixes for this were root-cause guesses and both did nothing: a
 * longer retry budget (bc429f3) on the theory that cleanup raced the shell's
 * force-kill, then killing the whole process tree (97fe8ab) on the theory that
 * a surviving grandchild held it. Rather than guess a third time, this works
 * with the behaviour actually measured: the contents are free, so take them.
 *
 * A clone left as an empty directory costs a directory entry instead of ~35MB,
 * and sweepStaleClones() collects it on a later run.
 */
function removeCloneDir(dir: string): 'removed' | 'emptied' | 'failed' {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    return 'removed';
  } catch {
    // Fall through: the root may be busy while its contents are not.
  }
  let complete = true;
  try {
    for (const name of fs.readdirSync(dir)) {
      try {
        fs.rmSync(path.join(dir, name), { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
      } catch {
        complete = false;
      }
    }
  } catch {
    return 'failed';
  }
  try {
    fs.rmdirSync(dir);
    return 'removed';
  } catch {
    return complete ? 'emptied' : 'failed';
  }
}

function cleanupRepoClones(): void {
  for (const release of cloneLocks.splice(0)) release();
  lockedClones.clear();
  // Never delete a pre-populated cache — it is reused across runs and (with a
  // per-model copy) across concurrent campaigns.
  if (!process.env.SIDECAR_SWE_REPO_CACHE) {
    for (const dir of repoClones.values()) {
      // Best-effort, and it MUST NOT throw. This runs in a `finally` after the
      // task loop, so a throw here skipped the `preds.{arm}.jsonl` writes
      // immediately below — the files the official swebench harness actually
      // consumes. A whole run's output was lost to a failed cleanup of a temp
      // directory.
      //
      // The EPERM is NOT read-only pack files, which is what this comment used
      // to claim: clearing the read-only bit changes nothing. Windows refuses to
      // remove a directory that is a live process's working directory, and the
      // per-task shell has its cwd there. toolRuntime.dispose() now kills it,
      // but ShellSession.dispose() sends SIGTERM and only force-kills after 3
      // SECONDS — so cleanup arriving immediately after the last task can still
      // land while the shell is dying. Measured: a 6-task run left exactly one
      // clone behind, and plain rmSync removed it the moment the run's process
      // exited.
      //
      // The retry budget below was raised from 1s to 4.5s to outlast that
      // force-kill. MEASURED: it did not help. A second 6-task run still left
      // exactly one clone behind, and the same directory deleted cleanly the
      // moment the run's process exited.
      //
      // So the holder is very likely a GRANDCHILD, not the shell: run_command
      // starts python inside the shell, and killing a process on Windows does
      // not kill its children. Orphaned venv pythons from earlier runs are still
      // on this box, which is exactly that failure mode. Fixing it properly
      // means killing the whole process tree in ShellSession.dispose() -- a
      // change to PRODUCT code, on the shell every user's run_command goes
      // through, and worth measuring on its own rather than smuggling in here.
      //
      // Residual: one clone per repo per run, which sweepStaleClones() collects
      // on a later run. Down from 167. Losing the directory still costs disk and
      // not correctness.
      const outcome = removeCloneDir(dir);
      if (outcome === 'emptied') {
        console.warn(`[swe] clone root still busy, emptied instead: ${dir}`);
      } else if (outcome === 'failed') {
        console.warn(`[swe] could not remove or empty clone: ${dir}`);
      }
    }
  }
  repoClones.clear();
}

const RETRIEVAL_TOPK = parseInt(process.env.SIDECAR_SWE_RETRIEVAL_TOPK ?? '6', 10);
// Mirrors SIDECAR_EVAL_CLIFF_GATE in agentHarness. The SWE path hardcoded the
// gate on, so the arm where injection was actually measured to hurt (top-6
// UNTRIMMED: 55% vs 85% for the leader alone) could not be run here at all.
const CLIFF_GATE = process.env.SIDECAR_SWE_CLIFF_GATE !== '0';

// Real RAG: SideCar's symbol-embedding index (local MiniLM, tree-sitter symbols)
// per repo, memoized (the build is the expensive part). Set on each task's
// ToolRuntime so the agent's real `project_knowledge_search` tool queries it —
// the same retrieval the product uses, not a bespoke keyword injection. Keyed by
// repo AND commit: keyed by repo alone, a task reused the index of whichever task
// of that repo ran first in the process, and task ids sort as text
// (pytest-11148, 2023, before pytest-5692, 2019), so a task could search a later
// commit's code. The disk cache below makes a repeat commit a reload.
const repoIndexCache = new Map<string, Promise<SymbolEmbeddingIndex>>();
function getRepoIndex(repo: string, dir: string): Promise<SymbolEmbeddingIndex> {
  const head = git(['rev-parse', 'HEAD'], dir).trim();
  let p = repoIndexCache.get(`${repo}@${head}`);
  if (!p) {
    // SIDECAR_SWE_RAG_MAX_FILES caps how many files the in-memory index embeds.
    // Full-repo embedding (django ≈ 4000 files) is minutes of MiniLM CPU inference;
    // a smaller cap makes a run start fast when the exact retrieval set doesn't
    // matter (e.g. measuring end-to-end context growth). Unset = full index.
    const maxFilesEnv = process.env.SIDECAR_SWE_RAG_MAX_FILES;
    const opts = maxFilesEnv ? { maxFiles: Number(maxFilesEnv) } : {};
    // Disk cache: build once per (repo, checked-out commit, maxFiles), then reuse
    // across processes — the ~5-8min MiniLM build becomes a ~few-second reload.
    // `dir` is at base_commit (prepareRepo just reset it), so the commit pins the
    // exact tree the vectors describe. SIDECAR_SWE_RAG_NO_CACHE forces a rebuild.
    const commit = head.slice(0, 12);
    const cacheBase = process.env.SIDECAR_SWE_REPO_CACHE || os.tmpdir();
    const key = `${repo.replace(/[/\\]/g, '_')}_${commit}_${maxFilesEnv || 'full'}`;
    const prefix = path.join(cacheBase, 'rag-cache', key);
    if (process.env.SIDECAR_SWE_RAG_NO_CACHE) {
      p = loadOrBuildRepoIndex(dir, path.join(os.tmpdir(), `rag-nocache-${Date.now() % 1e9}`), opts);
    } else {
      p = loadOrBuildRepoIndex(dir, prefix, opts);
    }
    // Keep only the latest index: both arms of a task run back to back, and a
    // map of one full index per commit would grow for the whole campaign.
    repoIndexCache.clear();
    repoIndexCache.set(`${repo}@${head}`, p);
  }
  return p;
}

/**
 * The config an arm runs with: the arm's overrides plus the run's env switches.
 * The manifest describes this same object; it used to describe the arm alone,
 * so SIDECAR_SWE_SCRATCH_CLEANUP=0 ran with cleanup off while the manifest said
 * on (#573).
 */
function armRunConfig(arm: ArmName) {
  // Experiment: SIDECAR_SWE_REDCHECK_RATCHETED=1 turns on both experimental
  // red-check settings, applied on top of the arm so its own keys are untouched.
  return {
    ...getConfig(),
    sandboxEnabled: false,
    ...armConfigOverrides(arm),
    ...(REDCHECK_RATCHETED ? { redCheckPythonRunnersEnabled: true, redCheckRatchetedEnabled: true } : {}),
    ...(SCRATCH_CLEANUP !== null ? { scratchCleanupEnabled: SCRATCH_CLEANUP } : {}),
    ...(RUN_STATUS !== null ? { runStatusNotesEnabled: RUN_STATUS } : {}),
    ...(TOOL_BUDGETS ? { scaffoldingOverrides: withToolBudgets(getConfig().scaffoldingOverrides, TOOL_BUDGETS)! } : {}),
  };
}

async function solve(task: SweTask, arm: ArmName): Promise<SwePrediction> {
  const start = Date.now();
  // Clone reset, venv build, RAG index and cold start: recorded apart from the agent's time (#573).
  let setupMs: number | undefined;
  // A host suspend mid-task makes stalled requests look like model failures (#259).
  const suspendWatch = startSuspendWatch();
  // Each benchmark task is independent — clear the backend circuit breaker so a
  // flaky earlier task (transient network blips against a remote endpoint) can't
  // leave the breaker OPEN and fast-fail every subsequent task. The breaker is a
  // cross-task process singleton; without this reset one bad task poisons the run.
  circuitBreaker.reset();
  let patch = '';
  let failureReason: string | null = null;
  let dir: string | null = null;
  let venvDir: string | null = null;
  // The per-task venv from isolatedHostEnv: swept and deleted with the task (#573).
  let isolatedDir: string | null = null;
  // Without a venv the task relies on the machine's Python; false means none
  // runs in the task shell, so every `python` fails with 127 (undefined: a venv).
  let envPython: boolean | undefined;
  let taskEnvKind: 'venv' | 'isolated-host' | 'none' = 'none';
  let scratchDir: string | null = null;
  let workspaceSnapshot: ShellChangeSnapshot | null = null;
  let shellChanged: string[] = [];
  let shellChangeDrift: ShellChangeDrift | undefined;
  let shellProcessesStopped = true;
  let restoreMock: (() => void) | null = null;
  // Hoisted so the finally below can dispose it even when the run throws.
  let toolRuntime: ToolRuntime | null = null;
  // F1 failure-taxonomy bucket the loop terminated with (null = natural
  // completion). Diagnostic: lets us see WHY a run ended (stuck / timeout /
  // incomplete / bad-reasoning) instead of inferring it from patch shape alone.
  let terminationBucket: import('../../bench/swe/types.js').SweTerminationBucket | null = null;
  let endedOnPromotedThinking = false;
  // Did the keep-best ratchet revert scaffold-tail changes this run? Detected
  // from the loop's ♻️ marker — the third-arm ablation's revert-rate signal.
  let ratchetReverted = false;
  // Tool-call count is the infra-vs-capability discriminator (ported from
  // agentHarness's hasModelContent guard): a run that issued ZERO tool calls
  // never engaged the repo — it stalled or the model request timed out
  // (firstTokenTimeout, 300s) — so its empty patch is an infrastructure
  // failure, not the model failing the task. The ablation excludes these.
  let toolCalls = 0;
  // File-tool mutation targets. captureDiff also discovers eligible shell changes
  // relative to workspaceSnapshot while keeping unrelated repo drift out.
  const touchedPaths = new Set<string>();
  const activeBackgroundCommands = new Set<string>();
  const backgroundChecksByToolId = new Map<string, string>();
  // Touched paths captureDiff left out (outside the clone, scratch files since
  // removed, ignored), and the error if the capture itself failed.
  let captureDropped: DroppedPath[] = [];
  let captureError: string | null = null;
  // Did the RAG retrieve a gold-patch file in the top-k (localization recall)?
  // SWE-bench as a RAG benchmark — undefined when the gold patch isn't known.
  let retrievalRecall: boolean | undefined;
  // Context-size instrumentation: the backend's ACTUAL prompt-token count per
  // turn (Ollama's prompt_eval_count via usage.inputTokens), so ballooning is
  // measured, not guessed. peak = the largest prompt the model was asked to
  // prefill in this solve.
  let peakInputTokens = 0;
  // Token totals over every request in the solve, priced at the end (#261).
  const tokens = emptyTotals();
  // Turn count = the highest loop iteration reached (each iteration is a full
  // model generation pass). The on-vs-off latency axis: scaffold-on can drive
  // MORE turns when a gate re-prompts or an autofix bounces an edit.
  let turns = 0;
  // How often the scaffold fired, from the loop's onOutcome meta. NOT zero on
  // scaffold-off: the total includes loop controls (action reprompts, malformed
  // calls, degenerate turns, stub retries, the unapplied-edit nudge) that run in
  // both arms. verificationGates is the part the arm switches off; a high count
  // of it paired with worse resolution is the harmful-scaffold signal (#196).
  let scaffoldInterventions = 0;
  let verificationGates = 0;
  let loopControls = 0;
  // Per-run decision counts (e.g. completion_gate.finding.needsTestRun: 2),
  // so a run's own summary answers "did my trigger fire" with no log parsing.
  let decisionCounts: Record<string, number> = {};
  let provider: string | undefined;
  try {
    dir = prepareRepo(task);
    // Point the vscode mock's fs/workspaceFolders/findFiles at the clone — without
    // this the agent's read_file hits the stub mock ("mock file content", 63b) and
    // loops until cycle detection bails. This is the same hook installSandbox uses.
    restoreMock = mountWorkspaceRoot(dir);
    // Build (or reuse) the per-(repo,version) uv venv so run_tests/run_command
    // execute against installed deps. null = no local env (native-dep repo) →
    // the agent runs without one (blind) until the container fallback lands.
    const taskEnv = task.version ? setupTaskEnv(task.repo, task.version, dir, ENV_CACHE_BASE, ENV_SPECS) : null;
    venvDir = taskEnv?.venvDir ?? null;
    const hostEnv = !taskEnv && ISOLATE_HOST ? isolatedHostEnv(ENV_CACHE_BASE, `${task.instance_id}@${arm}`) : null;
    isolatedDir = hostEnv?.VIRTUAL_ENV ?? null;
    taskEnvKind = taskEnv ? 'venv' : hostEnv ? 'isolated-host' : 'none';
    const baseEnv = taskEnv?.env ?? hostEnv ?? undefined;
    scratchDir = ISOLATE_SHELL ? prepareScratchDir(path.join(OUT, 'scratch'), task.instance_id, arm) : null;
    const isolatedEnv = scratchDir
      ? isolateShellEnv(baseEnv ?? (process.env as Record<string, string>), scratchDir)
      : baseEnv;
    const shellEnv = NETWORK_BLOCK
      ? blockNetworkEnv(isolatedEnv ?? (process.env as Record<string, string>))
      : isolatedEnv;
    if (!taskEnv) {
      envPython = pythonRuns(shellEnv ?? (process.env as Record<string, string>));
      if (!envPython)
        console.warn(
          `[swe]   ${task.instance_id}: no venv for ${task.repo} and no python runs in the task shell -- ` +
            'every python command will fail on the machine, not the model',
        );
    }
    toolRuntime = new ToolRuntime(dir, shellEnv);
    // Real RAG: attach the repo's symbol-embedding index so the agent's
    // project_knowledge_search tool queries it (same retrieval as the product),
    // and seed the orientation block from the SAME index — real symbol bodies,
    // not the old keyword-ranked file heads.
    const repoIndex = await getRepoIndex(task.repo, dir);
    toolRuntime.symbolEmbeddings = repoIndex;
    if (SHELL_CAPTURE) {
      try {
        workspaceSnapshot = snapshotShellWorkspace(dir);
      } catch {
        shellChangeDrift = { reason: 'snapshot-unavailable', pathCount: 0 };
      }
    }
    const retrieval = await retrieveContext(repoIndex, task.problem_statement, dir, RETRIEVAL_TOPK, CLIFF_GATE);
    retrievalRecall = task.patch ? goldFilesInTopK(retrieval.hits, task.patch).recalled : undefined;
    // API key defaults to 'ollama' (local, authless). Set SIDECAR_SWE_API_KEY to
    // a bearer token to drive a remote OpenAI-compatible endpoint instead — e.g.
    // a Vast box's token-authed /v1 edge (OLLAMA_HOST=http://<host>:<port>), which
    // uses independent HTTP requests rather than a fragile persistent SSH tunnel.
    const basePrompt = buildBaseSystemPrompt({
      isLocal: true,
      extensionVersion: '0.0.0-bench',
      repoUrl: '',
      docsUrl: '',
      root: dir,
      approvalMode: 'autonomous',
      // The prompt names only tools the catalog below offers (#485).
      offersTool: (name) => !SWE_EXCLUDED_TOOLS.has(name),
    });
    const systemPrompt = HARNESS_OVERRIDES ? applyToSystemPrompt(basePrompt, HARNESS_OVERRIDES.overrides) : basePrompt;
    // Trajectory: append every event to disk LIVE (not buffered-then-dumped), so
    // a run is watchable mid-flight with `tail -f` — same observability the
    // real product/logger gives, instead of a black box until the solve ends.
    // Tool RESULTS carry a content snippet so run_tests/run_command output (the
    // real test feedback) is visible, not just a byte count.
    const trajPath = path.join(OUT, `trajectory.${task.instance_id}.${arm}.log`);
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(trajPath, '');
    // Elapsed-ms stamps (not wall clock) so trajectories stay diffable across
    // runs. Without these, model time and tool time are indistinguishable: a
    // `run_command` that runs django's suite for four minutes looks identical
    // to a slow model turn, which made every latency question about this
    // harness undecidable.
    const solveStartedAt = Date.now();
    const traj = (line: string): void => {
      try {
        fs.appendFileSync(trajPath, `[+${Date.now() - solveStartedAt}ms] ${line}\n`);
      } catch {
        /* best-effort logging — never fail a solve on a log write */
      }
    };
    const snippet = (s: string): string => s.replace(/\s+/g, ' ').trim().slice(0, 300);
    // onText streams token-by-token; buffer it and flush a whole message as one
    // line (before the next tool call / at termination) so the log is readable.
    let textBuf = '';
    const flushText = (): void => {
      const t = textBuf.replace(/\s+/g, ' ').trim();
      if (t) traj(`  text: ${t.slice(0, 300)}`);
      textBuf = '';
    };
    const callbacks: AgentCallbacks = {
      onText: (t) => {
        if (t.includes('Keep-best ratchet reverted')) ratchetReverted = true;
        textBuf += t;
      },
      onToolCall: (name, input, toolId) => {
        flushText();
        toolCalls += 1;
        if (name === 'run_command' && typeof input.command_id === 'string') {
          backgroundChecksByToolId.set(toolId, input.command_id);
        }
        const arg = (input.path || input.pattern || input.query || input.command || '') as string;
        // Record which files the agent mutates, so captureDiff can scope the
        // patch to exactly those (immune to unrelated repo-state drift).
        if (
          (name === 'edit_file' || name === 'write_file' || name === 'delete_file') &&
          typeof input.path === 'string'
        ) {
          touchedPaths.add(input.path);
        }
        traj(`TOOL ${name}${arg ? ` ${String(arg).slice(0, 120)}` : ''}`);
      },
      onToolResult: (name, result, isError, toolId) => {
        // A 300-char PREVIEW for the human-readable live log. The full result,
        // bytes intact, is in the per-task `*.jsonl` written by
        // trajectoryLog.ts -- that is the record analyses must read. Comparing
        // previews once certified two runs' test output as identical when only
        // the first 2000 chars matched.
        const snip = snippet(result);
        traj(`  → ${name} ${isError ? 'ERROR' : 'ok'} (${result.length}b)${snip ? `: ${snip}` : ''}`);
        if (name === 'run_command') {
          const started = result.match(/^Background command started with ID:\s*(\S+)/);
          if (started) activeBackgroundCommands.add(started[1]);
          const checkedId = backgroundChecksByToolId.get(toolId);
          if (checkedId && result.startsWith('Background command finished')) {
            activeBackgroundCommands.delete(checkedId);
          }
          backgroundChecksByToolId.delete(toolId);
        }
      },
      onUsage: (usage) => {
        // Ground-truth context size: what the model actually prefilled this turn.
        if (usage.inputTokens > peakInputTokens) peakInputTokens = usage.inputTokens;
        addUsage(tokens, usage);
        const cached = usage.cacheReadInputTokens || usage.cacheCreationInputTokens;
        traj(
          `  CONTEXT in=${usage.inputTokens}tok out=${usage.outputTokens}tok (peak_in=${peakInputTokens})` +
            (cached ? ` cache_read=${usage.cacheReadInputTokens} cache_write=${usage.cacheCreationInputTokens}` : ''),
        );
      },
      onTurnStop: ({ stopReason, providerStopReason }) => {
        // #672: how the turn ended, as reported and as Ollama said it.
        traj(
          `  STOP reason=${stopReason}${providerStopReason !== undefined ? ` done_reason=${providerStopReason}` : ''}`,
        );
      },
      onIterationStart: (info) => {
        // The loop increments iteration at the top of each pass, so the last
        // value seen is the turn count the run terminated on.
        turns = info.iteration;
      },
      onOutcome: (bucket, meta) => {
        flushText();
        terminationBucket = sweTerminationBucket(bucket, meta?.aborted); // #271
        if (meta) {
          scaffoldInterventions = meta.scaffoldInterventions;
          verificationGates = meta.verificationGates ?? 0;
          loopControls = meta.loopControls ?? 0;
          endedOnPromotedThinking = meta.endedOnPromotedThinking === true;
        }
        traj(
          `TERMINATION: ${terminationBucket ?? 'natural'} turns=${turns} scaffoldInterventions=${scaffoldInterventions} ` +
            `(gates=${verificationGates} loopControls=${loopControls})` +
            (endedOnPromotedThinking ? ' promotedThinking=1' : ''),
        );
      },
      onDone: () => flushText(),
    };
    // Experiment: SIDECAR_SWE_REDCHECK_RATCHETED=1 turns on both experimental
    // red-check settings -- Python runners/repro scripts arm the gate, and the
    // gate's retries run under the keep-best ratchet (snapshot before, revert
    // unless the verification signal improved). Off = the shipped defaults.
    // Recorded in the manifest and applied on top of the arm so the arm's own
    // keys (incl. keepBestRatchetEnabled: true on scaffold-on) are untouched.
    const armConfig = armRunConfig(arm);
    // The product's catalog minus the tools the benchmark must not offer --
    // run_tests (wrong runner, false "ok") and web_search (the fix for a
    // public upstream bug can be searched for). Reasons: bench/swe/toolCatalog.ts.
    const toolCatalog = (() => {
      const catalog = sweToolCatalog(getToolDefinitionsForTier('full', undefined, armConfig));
      return HARNESS_OVERRIDES ? applyToToolDefinitions(catalog, HARNESS_OVERRIDES.overrides) : catalog;
    })();
    // Wrappers wrap only offered tools: an extraTool bypasses the catalog gate (#484).
    const findArmTool = offeredToolFinder(toolCatalog, (name) => findTool(name, undefined, armConfig));
    const stableTools = STABLE_OUTPUT ? stableOutputTools(findArmTool) : [];
    const guardedTools = SHELL_GUARD ? shellGuardTools(stableTools, findArmTool, new ShellRootGuard(dir)) : stableTools;
    const extraTools = NETWORK_BLOCK ? networkGuardTools(guardedTools, findArmTool) : guardedTools;
    const options: AgentOptions = {
      approvalMode: 'autonomous',
      maxIterations: iterationCeiling().maxIterations,
      ...(CONTEXT_TOKENS !== null
        ? { maxTokens: historyTokenBudget(CONTEXT_TOKENS, armConfig.agentMaxTokens, systemPrompt).history }
        : {}),
      toolRuntime,
      // Critical: fs tools resolve paths via resolveRootUri(context), which
      // honors context.cwd first. Without cwdOverride they'd resolve against the
      // (wrong) default workspace root — read_file returned a 63-byte not-found
      // and the agent looped until cycle detection bailed. cwdOverride pins
      // every fs tool to the cloned repo (the Shadow Workspace mechanism).
      cwdOverride: dir,
      // The only abort here is the per-task timer, so a timed-out run still gets
      // its scratch files moved before the diff is taken (#511). Cleanup is
      // itself off when the arm turns scratchCleanupEnabled off.
      scratchCleanupOnAbort: true,
      // File references come from the issue, not the harness instructions
      // around it: the no-read gate named the test-scoping example and the
      // code-as-text reprompt targeted it (#391).
      fileReferenceText: task.problem_statement,
      confirmFn: async () => 'Allow',
      config: armConfig,
      toolOverride: toolCatalog,
      // Runs in BOTH arms: this is a zero-token deterministic control, like cycle
      // detection and the thrash defenses, not part of the verification
      // scaffolding under test. A whole-suite invocation is a harness-cost bug
      // (thousands of tests, truncated output) that would otherwise distort both
      // arms' wall clock and leave the agent with no usable test signal.
      extraPolicyHooks: [wholeSuiteGuard()],
      ...(extraTools.length > 0 ? { extraTools } : {}),
    };
    const userMsg = buildTaskPrompt(task, retrieval.context, taskEnv, dir);
    const messages: ChatMessage[] = [{ role: 'user', content: userMsg }];
    // Initial-prompt size BEFORE the first model call — logged unconditionally so
    // a first-token timeout (which produces no usage event) still tells us how big
    // the turn-0 context was, and which piece (system prompt vs RAG orientation vs
    // problem statement) dominates it.
    traj(
      `INIT system=${systemPrompt.length}c user=${userMsg.length}c ` +
        `(rag_orientation=${retrieval.context.length}c problem=${task.problem_statement.length}c) ` +
        `total≈${systemPrompt.length + userMsg.length}c`,
    );
    // The shared core owns client construction, system-prompt assignment, the
    // abort/timeout, and surface recording — the four things this file used to
    // re-implement, and where it silently diverged from agentHarness (hardcoded
    // ollama backend, unrecorded prompt surface, timeouts indistinguishable
    // from failures).
    const session = createTurnLoopSession({
      model: MODEL,
      baseUrl: normalizeOllamaHost(process.env.OLLAMA_HOST || '') || 'http://localhost:11434',
      apiKey: process.env.SIDECAR_SWE_API_KEY || 'ollama',
      provider: SWE_PROVIDER,
      systemPrompt,
      options,
      // This file's own per-task trajectory callbacks are preserved; the session
      // wraps them, so SWE keeps its elapsed-ms log AND gains the structured
      // record promptlab reads.
      callbacks,
      timeoutMs: PER_TASK_MS,
      caseId: task.instance_id,
      arm,
      trial: 0,
      ragOrientationChars: retrieval.context.length,
      logDir: OUT,
    });
    // Start every task from a COLD prompt cache. Ollama with a pinned seed is
    // deterministic only for a given cache state: two runs of the same task at
    // the same seed diverged in the model's own call with every prior tool
    // result byte-identical, because each task's first turn depended on what
    // the previous task had left cached. See bench/swe/modelCache.ts for the
    // measurement. ~5s per task; SIDECAR_SWE_WARM_MODEL=1 skips it, and so does
    // any non-Ollama backend, which has no such endpoint (COLD_START above).
    if (COLD_START) {
      const unload = unloadModelRequest(SWE_HOST, MODEL);
      try {
        const res = await fetch(unload.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: unload.body,
          signal: AbortSignal.timeout(30_000),
        });
        if (!res.ok)
          console.warn(`[swe] model unload for ${task.instance_id} returned ${res.status}; task starts warm`);
      } catch (err) {
        // Best-effort, but never silent: a warm start is a reproducibility
        // loss, and a run must say so rather than look reproducible.
        console.warn(`[swe] model unload for ${task.instance_id} failed (${(err as Error).message}); task starts warm`);
      }
    }
    setupMs = Date.now() - start;
    try {
      await session.run(messages);
    } finally {
      // The loop's own reporting — compaction, dedup, scoped drafts, the
      // reprompt hooks — goes to state.logger, which this harness collects but
      // never wrote anywhere. A hook that fired and then declined looked
      // identical to a hook that never ran: a scoped-author smoke run produced
      // no drafts on four eligible no-op edits, and there was no way to tell
      // whether it had rejected them or never executed. agentHarness folds these
      // into its trajectory (ac2bb81); so does this now.
      for (const line of session.loopLog) {
        fs.appendFileSync(trajPath, `${JSON.stringify({ t: Date.now() - start, type: 'loop', line })}\n`);
      }
      // The structured half. The `loop` lines above are formatted English, so an
      // experiment on a new gate finding could not verify its own trigger from
      // them (PR #70, 2026-09-14) — the line reports a COUNT of unverified edits
      // and never names the finding. These carry the fields instead.
      for (const decision of session.loopDecisions) {
        fs.appendFileSync(trajPath, `${JSON.stringify({ t: Date.now() - start, type: 'decision', ...decision })}\n`);
      }
      decisionCounts = summarizeDecisions(session.loopDecisions);
      provider = session.provider;
      const closed = session.close(terminationBucket ?? 'natural');
      // A timeout is a fact about the configuration, not the model. It used to
      // arrive as a bare abort and land in the same bucket as a real failure.
      if (closed.timedOut && !failureReason) failureReason = `per-task timeout after ${PER_TASK_MS}ms`;
    }
  } catch (err) {
    // Surface the cause — a silently swallowed failure here turned a broken
    // OLLAMA_HOST into 150 instant 'EMPTY' rows that looked like model
    // behavior (observed live). The `[kind]` tag makes that class of mistake
    // visible at a glance instead of after 150 rows.
    const classified = reasonAfterThrow(failureReason, err);
    failureReason = classified.reason;
    console.error(`[swe] solve failed for ${task.instance_id} (${arm}) [${classified.kind}]:`, classified.reason);
  } finally {
    // ShellSession does not expose process-group state. If a background command
    // is still unconfirmed, avoid expanding the patch from its writes.
    shellProcessesStopped = activeBackgroundCommands.size === 0;
    // Dispose the per-task shell. ToolRuntime spawns a PERSISTENT shell whose
    // cwd is the clone, and nothing ever released it: one orphaned shell per
    // task (50 per run), each pinning a directory that Windows then refuses to
    // delete. That is what produced the cleanup warnings --
    //
    //   EPERM, Permission denied: \\?\C:\...\swe-repo-astropy_astropy-e3LOTH
    //
    // note the failure is on the DIRECTORY, not on a file inside it: on Windows
    // a directory that is any live process's working directory cannot be
    // removed. 184 such warnings across the runs recorded so far, and the
    // clones they left behind were still on disk days later.
    toolRuntime?.dispose();
    // ...and anything that outlived it (#260): a venv launcher and the base
    // interpreter it started escape the tree kill on Windows.
    if (dir) {
      // The isolated venv too: a timed-out pytest started through it kept
      // running, writing in the shared clone during the next task.
      const swept = sweepTaskSurvivors([dir, venvDir, isolatedDir].filter((d): d is string => d !== null));
      if (swept.listError)
        console.warn(`[swe]   ${task.instance_id}: survivor sweep could not list processes: ${swept.listError}`);
      else if (swept.found > 0)
        console.log(
          `[swe]   ${task.instance_id}: killed ${swept.killed}/${swept.found} process(es) left after the task`,
        );
    }
    // ALWAYS attempt the diff, including after a throw. `captureDiff` used to
    // sit inside the try AFTER the agent loop, so any abort — per-task timeout,
    // fetch failure, stream error — skipped it and forced an empty patch,
    // discarding edits the agent had already written to disk. `touchedPaths` is
    // populated during the run, so the diff is recoverable. The loss was not
    // random: it fell on whichever arm ran longest, systematically understating
    // scaffolded arms.
    // `dir` is null only when prepareRepo itself threw — no checkout, so there
    // is genuinely nothing on disk to salvage.
    // A failed capture used to be swallowed into '' -- indistinguishable from
    // "the agent changed nothing". It is now logged and recorded on the row.
    try {
      if (dir) {
        const captured = captureDiff(
          dir,
          task.base_commit,
          touchedPaths,
          SHELL_CAPTURE ? workspaceSnapshot : undefined,
          shellProcessesStopped,
        );
        patch = captured.patch;
        captureDropped = captured.dropped;
        shellChanged = captured.shellChanged ?? [];
        shellChangeDrift = captured.drift ?? shellChangeDrift;
        if (captureDropped.length > 0) {
          console.log(
            `[swe]   ${task.instance_id}: capture left out ${captureDropped.map((d) => `${d.path} (${d.reason})`).join(', ')}`,
          );
        }
      }
    } catch (err) {
      patch = '';
      captureError = (err as Error).message.split('\n')[0];
      console.warn(`[swe]   ${task.instance_id}: PATCH CAPTURE FAILED: ${captureError}`);
    }
    if (restoreMock) restoreMock();
    // The scratch folder holds only what the task's own shell wrote there.
    if (scratchDir) fs.rmSync(scratchDir, { recursive: true, force: true, maxRetries: 3 });
    // One per task and arm; it was never deleted, so every run left a venv per row.
    if (isolatedDir) fs.rmSync(isolatedDir, { recursive: true, force: true, maxRetries: 3 });
    // Don't delete the clone — it's cached and reset per task. cleanupRepoClones() at the end.
  }
  // A suspend outranks whatever the run then reported (a timeout, an empty
  // patch): the cause was the host, so it is labeled infra and kept, after the
  // prefix, for reading. A patch the run produced anyway still counts.
  const suspendedMs = suspendWatch.suspendedMs();
  if (suspendedMs) failureReason = suspendReason(suspendedMs) + (failureReason ? `; then: ${failureReason}` : '');
  return {
    instance_id: task.instance_id,
    arm,
    model_patch: patch,
    durationMs: Date.now() - start,
    ...(setupMs !== undefined ? { setupMs } : {}),
    terminationBucket,
    ...(endedOnPromotedThinking ? { endedOnPromotedThinking } : {}),
    toolCalls,
    failureReason,
    ...(suspendedMs ? { suspendedMs } : {}),
    ...(captureDropped.length > 0 ? { captureDropped } : {}),
    ...(captureError ? { captureError } : {}),
    ...(shellChanged.length > 0 ? { shellChanged } : {}),
    ...(shellChangeDrift ? { shellChangeDrift } : {}),
    retrievalRecall,
    ...(envPython !== undefined ? { envPython } : {}),
    taskEnv: taskEnvKind,
    ratchetReverted,
    peakInputTokens,
    turns,
    scaffoldInterventions,
    verificationGates,
    loopControls,
    decisionCounts,
    provider,
    tokens,
    cacheHitRate: cacheHitRate(tokens),
    costUsd: runCostUsd(MODEL, tokens),
  };
}

function buildTaskPrompt(task: SweTask, retrievalContext: string, taskEnv: TaskEnv | null, repoDir: string): string {
  // With a working environment, ask for the real coding loop (reproduce → fix →
  // verify). Give the exact Python test command from the spec and steer AWAY
  // from run_tests: its auto-detection picks the wrong runner in repos that also
  // ship a package.json (e.g. django's `pretest: eslint`). Without an env, the
  // old blind "minimal change then stop" is all the agent can do.
  const runner = taskEnv?.testCmd ?? './run tests';
  const pathRunner =
    taskEnv && TEST_TARGETS === 'runner' ? renderPathRunnerInstructions(runner, runnerFamily(runner), repoDir) : null;
  const workflow = pathRunner
    ? `The repository's dependencies are installed in the active environment. Run its Python tests with ` +
      `run_command.\n\n${pathRunner}`
    : taskEnv
      ? `The repository's dependencies are installed in the active environment. Run its Python tests with ` +
        `run_command.\n\n` +
        `You MUST scope every test run to the module for this issue by appending a test label:\n` +
        `  ${runner} <test_label>\n` +
        `The label is the runner's own MODULE notation, not a filesystem path:\n` +
        // No literal placeholder PATH in the incorrect examples: the model read
        // `tests/some_module/tests.py` -- this prompt's own example -- 143 times
        // in one 300-run matrix (63% of all read_file failures). It cannot tell
        // an example from an instruction; describe the wrong shapes instead.
        `  correct:   \`${runner} <module>\`   or   \`${runner} <module>.<test_file>\`\n` +
        `  incorrect: any filesystem path -- a directory under tests/, or a .py file\n` +
        `Drop any \`tests/\` prefix, trailing slash and \`.py\` suffix; use dots, not slashes. ` +
        `A path-shaped label is rejected by the runner with an import error and runs no tests at all.\n` +
        `A label names a TEST module, NOT the source module you edited — a source path runs zero tests ` +
        `and reports \`Ran 0 tests ... OK\`, which is a failure, not a pass.\n` +
        `${renderTestModuleHint(repoDir)}\n` +
        `Do NOT run \`${runner}\` with no label — that executes the project's entire suite (thousands of tests). ` +
        `It takes many minutes and its output is truncated before the part you need, so it cannot tell you ` +
        `whether your fix worked.\n\n` +
        `Reproduce the issue with a failing test, make the code change that fixes it, then re-run the scoped ` +
        `tests to verify before you finish.`
      : `Make the minimal code change that fixes it, then stop — do not write new tests.`;
  const head = `Resolve this GitHub issue in the repository. ${workflow}\n\nIssue:\n${task.problem_statement}`;
  return retrievalContext ? `${head}\n\n---\n${retrievalContext}` : head;
}

describe('SWE-bench Lite — prediction generation', () => {
  // Each task disposes its runtime, but a run vitest abandons on its timeout
  // never gets there, and on Windows the terminated worker runs no exit hook
  // (#245). afterEach still runs on a timeout.
  afterEach(() => disposeAllShellSessions());

  it.skipIf(!DATA)(
    `generates predictions for ${MODEL}`,
    async () => {
      sweepStaleClones();
      const all = parseTasks(fs.readFileSync(DATA as string, 'utf-8'));
      const sampled = sampleTasks(all, N, REPOS);
      // Take this shard's slice (round-robin over the deterministic sample).
      const tasks = SHARD_COUNT > 1 ? sampled.filter((_, i) => i % SHARD_COUNT === SHARD_INDEX) : sampled;
      // Every repository this run needs must be in the cache before the first
      // task starts, not discovered missing task by task (#292).
      const repoCache = process.env.SIDECAR_SWE_REPO_CACHE;
      if (repoCache) {
        const missing = missingCachedRepos(
          repoCache,
          tasks.map((t) => t.repo),
        );
        if (missing.length > 0) throw new Error(repoCacheMissMessage(repoCache, missing));
      }
      fs.mkdirSync(OUT, { recursive: true });

      // Provenance manifest (workstreams #1): every run records exactly what
      // produced it — model, seed, temperature, slice, arms — so a resolve/lift
      // number is reproducible and attributable, not a floating point estimate.
      const seedEnv = process.env.SIDECAR_AGENT_SEED;
      // The runtime underneath the run. The model TAG and the seed were already
      // pinned here; the engine serving them was not. An unrecorded Ollama
      // upgrade (0.33.3 -> 0.34.0 -> 0.34.2 inside ten days) changed how
      // thinking tokens count against `num_predict`, which swung one hook's
      // empty-reply rate from 7% to 35% with the code byte-identical — and
      // nothing in the run record could rule it in or out. The digest is here
      // for the same reason: a tag is a mutable pointer, a re-pull swaps the
      // weights silently. Best-effort; nulls when Ollama cannot be read.
      const ollamaHost = normalizeOllamaHost(process.env.OLLAMA_HOST || '') || 'http://localhost:11434';
      const runtime = await fetchRuntimeProvenance(ollamaHost, MODEL);
      console.info(`[swe] runtime: ${formatRuntimeProvenance(runtime)}`);

      const manifest = {
        model: MODEL,
        // Was the literal 'ollama' -- written into every shard-B manifest whose
        // client was actually speaking another backend. Now the resolved value.
        backend: detectProvider(ollamaHost, SWE_PROVIDER),
        providerSetting: SWE_PROVIDER,
        ollamaHost,
        // Whether every task started from a cold prompt cache (Ollama only).
        coldStartPerTask: COLD_START,
        ...runtime,
        agentTemperature: getConfig().agentTemperature,
        agentSeed: seedEnv !== undefined && seedEnv !== '' ? Number(seedEnv) : (getConfig().agentSeed ?? null),
        dataset: path.basename(DATA as string),
        taskCount: tasks.length,
        requestedN: N,
        shardIndex: SHARD_INDEX,
        shardCount: SHARD_COUNT,
        // Scaffold provenance: the version + the ACTUAL mechanism on/off state
        // per arm, so a resolve/lift number is attributable to the exact scaffold
        // that produced it (the scaffold evolves; results must be comparable only
        // across matching versions).
        scaffoldVersion: SCAFFOLD_VERSION,
        scaffold: Object.fromEntries(ARMS.map((arm) => [arm, describeScaffold(armRunConfig(arm))])),
        repos: REPOS,
        arms: ARMS,
        maxIterations: iterationCeiling().maxIterations,
        maxIterationsSource: iterationCeiling().source,
        // Non-null only for a deliberate budget experiment (SIDECAR_SWE_TOOL_BUDGETS).
        toolBudgetOverrides: TOOL_BUDGETS ?? null,
        retrievalTopK: RETRIEVAL_TOPK,
        redCheckRatcheted: REDCHECK_RATCHETED,
        scratchCleanup: SCRATCH_CLEANUP,
        runStatus: RUN_STATUS,
        // Null: the loop's default budget (128K), the window Ollama loads for most models.
        contextTokens: CONTEXT_TOKENS,
        stableToolOutput: STABLE_OUTPUT,
        shellGuard: SHELL_GUARD,
        shellIsolated: ISOLATE_SHELL,
        networkBlocked: NETWORK_BLOCK,
        testTargets: TEST_TARGETS,
        shellCapture: SHELL_CAPTURE,
        harnessOverrides: HARNESS_OVERRIDES
          ? { name: HARNESS_OVERRIDES.overrides.name, sha256: HARNESS_OVERRIDES.sha256 }
          : null,
        retrievalCliffGate: CLIFF_GATE,
        // The deterministic control layer. It isn't an arm override, so both
        // arms of an A/B share whatever these say (bench/swe/README). When
        // disabled, the run is a bare loop — a different baseline — and a
        // manifest that omits them reads like a normal guarded run (#365).
        // SIDECAR_DISABLE_CYCLE_DETECTION turns off the burst cap too
        // (src/agent/loop.ts), so that gets its own field.
        cycleDetectionDisabled: process.env.SIDECAR_DISABLE_CYCLE_DETECTION === 'true',
        burstCapDisabled: process.env.SIDECAR_DISABLE_CYCLE_DETECTION === 'true',
        circuitBreakerDisabled: process.env.SIDECAR_DISABLE_CIRCUIT_BREAKER === 'true',
        perTaskTimeoutMs: PER_TASK_MS,
        envCacheBase: ENV_CACHE_BASE,
        nodeVersion: process.version,
        createdAt: new Date().toISOString(),
      };
      fs.writeFileSync(path.join(OUT, 'run.manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
      console.info(
        `[swe] ${MODEL}: ${tasks.length} tasks × ${ARMS.length} arms, ` +
          `max ${iterationCeiling().maxIterations} iterations (${iterationCeiling().source})`,
      );

      const predictions: SwePrediction[] = [];
      const metaPath = path.join(OUT, 'predictions.meta.jsonl');
      fs.writeFileSync(metaPath, ''); // truncate; we append per prediction so a crash mid-run keeps progress
      // A run that can no longer prepare repositories stops instead of recording
      // a column of instant [infra] rows (bench/swe/prepStreak.ts).
      const prepStreak = new PrepFailureStreak();
      let prepStop: string | null = null;
      try {
        tasks: for (const task of tasks) {
          for (const arm of ARMS) {
            const p = await solve(task, arm);
            predictions.push(p);
            fs.appendFileSync(metaPath, JSON.stringify(p) + '\n');
            // The files the scorer reads, rewritten per task: written only after
            // the loop, an overrun of the vitest timeout lost all of them (#573).
            fs.writeFileSync(path.join(OUT, `preds.${arm}.jsonl`), toPredictionsJsonl(predictions, MODEL, arm));
            // Tag the failure kind inline. Now that an aborted run keeps its
            // edits, "1364b patch [infra]" is a distinct and useful state —
            // the model produced real work and the RUN died, which reads
            // nothing like a capability failure. Without the tag here you have
            // to cross-reference the `solve failed` line above to tell them
            // apart while scanning a log.
            const kind = p.suspendedMs
              ? 'infra:suspend'
              : p.failureReason
                ? classifyFailure(new Error(p.failureReason)).kind
                : null;
            console.info(
              `[swe]   ${task.instance_id} ${arm}: ${p.model_patch ? `${p.model_patch.length}b patch` : 'EMPTY'}` +
                `${kind ? ` [${kind}]` : ''} ` +
                `(${Math.round(p.durationMs / 1000)}s, ${p.turns} turns, ${p.verificationGates ?? 0} gate-fires, ${p.loopControls ?? 0} loop-controls)`,
            );
            prepStop = prepStreak.record(p);
            if (prepStop) {
              console.error(prepStop);
              break tasks;
            }
          }
        }
      } finally {
        cleanupRepoClones();
      }

      for (const arm of ARMS) {
        fs.writeFileSync(path.join(OUT, `preds.${arm}.jsonl`), toPredictionsJsonl(predictions, MODEL, arm));
      }
      console.info(`[swe] wrote predictions to ${OUT}/preds.{${ARMS.join(',')}}.jsonl (+ predictions.meta.jsonl)`);
      // The tasks a host suspend spoiled, to rerun (#259).
      const suspended = predictions.filter((p) => p.suspendedMs);
      if (suspended.length > 0) {
        console.warn(
          `[swe] ${suspended.length} task(s) ran across a host suspend; rerun them awake: ` +
            suspended.map((p) => `${p.instance_id} (${p.arm}, ${Math.round(p.suspendedMs! / 1000)}s)`).join(', '),
        );
      }
      // After the predictions so far are written: the run fails with the cause.
      if (prepStop) throw new Error(prepStop);
      expect(predictions).toHaveLength(tasks.length * ARMS.length);
    },
    RUN_TIMEOUT_MS,
  );
});
