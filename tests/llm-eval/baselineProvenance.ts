import * as fs from 'fs';
import * as path from 'path';
import { describeScaffold, type ScaffoldDescriptor } from '../../src/agent/scaffoldVersion.js';
import { DEFAULT_MAX_ITERATIONS } from '../../src/agent/loop/state.js';
import { resolveModelCapability } from '../../src/ollama/modelCapability.js';
import { resolveScaffoldingProfile, type ScaffoldingOverrides } from '../../src/agent/scaffoldingProfile.js';
import { ollamaNumCtxOverride } from '../../src/ollama/ollamaBackend.js';

/**
 * The run-level switches that change what the model sees, outside the scaffold
 * descriptor: the context window, and the eval harness's surface switches
 * (agentHarness.ts). Two runs that differ in any of them are measuring
 * different things, and their differences are not model regressions.
 */
export interface EvalSurface {
  /** Explicit context window (`ollamaNumCtx` setting, then SIDECAR_OLLAMA_NUM_CTX); null = the model's default. */
  numCtx: number | null;
  /** SIDECAR_EVAL_SYSTEM_PROMPT: full | minimal | none. */
  systemPrompt: string;
  /** SIDECAR_EVAL_TOOL_TIER: full | read. */
  toolTier: string;
  /** SIDECAR_EVAL_RAG_ORIENTATION (+ SIDECAR_EVAL_RAG_TOPK): 'off', or the raw setting. */
  ragOrientation: string;
  /** SIDECAR_EVAL_INJECT_CONTEXT: characters of injected context, 0 = off. */
  injectContext: number;
}

/** What a baseline recorded before EvalSurface existed was run under: no eval script set any of these. */
export const DEFAULT_EVAL_SURFACE: EvalSurface = {
  numCtx: null,
  systemPrompt: 'full',
  toolTier: 'full',
  ragOrientation: 'off',
  injectContext: 0,
};

/** Read the surface the current process runs with, by the same rules the harness and backend apply. */
export function currentEvalSurface(runConfig: Record<string, unknown>): EvalSurface {
  const env = process.env;
  const rag = env.SIDECAR_EVAL_RAG_ORIENTATION;
  const topK = env.SIDECAR_EVAL_RAG_TOPK;
  return {
    numCtx: ollamaNumCtxOverride(runConfig.ollamaNumCtx as number | null | undefined),
    systemPrompt: env.SIDECAR_EVAL_SYSTEM_PROMPT || 'full',
    toolTier: env.SIDECAR_EVAL_TOOL_TIER || 'full',
    ragOrientation: !rag || rag === '0' ? 'off' : topK ? `${rag} topK=${topK}` : rag,
    injectContext: Number(env.SIDECAR_EVAL_INJECT_CONTEXT ?? '0') || 0,
  };
}

/**
 * The conditions a recorded baseline was measured under.
 *
 * The baseline previously stored only results plus a model, a timestamp and the
 * extension version — none of which say what the agent was actually doing. A
 * comparison across a changed tool surface or a changed thinking configuration
 * is not a regression signal, and without this it was indistinguishable from
 * one.
 */
export interface BaselineProvenance {
  /** Model identifier exactly as invoked — a tag or quantisation change counts. */
  model: string;
  extensionVersion: string;
  /**
   * Ollama-specific: the other backends have no equivalent switch, so for them
   * this is constant and simply never diverges.
   */
  thinkingEnabled: boolean;
  /**
   * Iteration ceiling the run allowed. A baseline recorded under a tighter cap
   * measures how efficiently a model uses that budget, not whether it can finish
   * — 40% of local failures in the first sweep were runs stopped mid-work. The
   * guard could not see it, because provenance did not record it.
   */
  maxIterations: number;
  /**
   * The RUN-level scaffold. Per-case `configOverrides` are deliberately absent:
   * they are part of the case definition, versioned in git beside it, so two
   * runs of the same committed cases share them. What varies run to run — the
   * resolved settings and any env override — is what this has to capture.
   */
  scaffold: ScaffoldDescriptor;
  /** Context window and eval surface switches. Absent in older baselines, which ran under DEFAULT_EVAL_SURFACE. */
  surface?: EvalSurface;
}

export type Comparability = { comparable: true } | { comparable: false; divergences: string[] };

/** Throws if the version cannot be read — a baseline that cannot describe its
 *  own conditions must not be written, and an exception is that refusal. */
function readExtensionVersion(): string {
  const raw = fs.readFileSync(path.resolve(__dirname, '..', '..', 'package.json'), 'utf-8');
  return (JSON.parse(raw) as { version: string }).version;
}

/**
 * Snapshot the conditions the current run is executing under.
 *
 * `runConfig` must be the config the run actually executes with, not the env
 * overrides alone: the harness layers resolved settings under those, and a
 * snapshot built from the top layer would report every underlying flag at a
 * default the run never used.
 *
 * `thinkingEnabled` reads the same field the Ollama backend reads, so it
 * describes what the run DID, not what was requested.
 */
export function currentProvenance(model: string, runConfig: Record<string, unknown>): BaselineProvenance {
  return {
    model,
    extensionVersion: readExtensionVersion(),
    thinkingEnabled: runConfig.ollamaDisableThinking !== true,
    maxIterations: harnessMaxIterations(model, runConfig),
    scaffold: describeScaffold(runConfig),
    surface: currentEvalSurface(runConfig),
  };
}

/**
 * The ceiling the agent loop applies to an eval run. The harness passes no
 * maxIterations (per-case values aside), so the loop uses the model tier's
 * default when adaptive scaffolding is on, and DEFAULT_MAX_ITERATIONS when it
 * is off. This used to read `runConfig.agentMaxIterations`, a setting the loop
 * never sees on this path, so a strong model at 150 (#237) would have been
 * recorded at 50.
 */
export function harnessMaxIterations(model: string, runConfig: Record<string, unknown>): number {
  if (runConfig.adaptiveScaffoldingEnabled === false) return DEFAULT_MAX_ITERATIONS;
  const overrides = runConfig.scaffoldingOverrides as ScaffoldingOverrides | undefined;
  return resolveScaffoldingProfile(resolveModelCapability(model).tier, overrides).maxIterations;
}

const major = (version: string): string => version.split('.')[0];

function featureDrift(recorded: ScaffoldDescriptor, current: ScaffoldDescriptor): string[] {
  const keys = new Set([...Object.keys(recorded.features), ...Object.keys(current.features)]);
  return [...keys].filter((k) => (recorded.features[k] ?? false) !== (current.features[k] ?? false)).sort();
}

/**
 * Decide whether a recorded baseline can be compared against the current run.
 *
 * Deliberately narrow about what invalidates. A scaffold MINOR/PATCH bump or an
 * extension release does NOT — a guard that fires on every release is ignored,
 * which fails as surely as one that never fires. What breaks comparability is a
 * change to what was being measured: the scaffold MAJOR boundary that
 * docs/scaffold-versions.md already calls not directly comparable, the set of
 * active mechanisms, whether the model could think, and which model it was.
 *
 * Pure by design — no I/O beyond the version read, no vitest, no model. That is
 * what lets the guard run in the normal suite, where the evals it protects
 * cannot.
 */
export function compareProvenance(
  recorded: BaselineProvenance | undefined,
  current: BaselineProvenance,
): Comparability {
  if (!recorded) {
    return {
      comparable: false,
      divergences: ['no provenance recorded — this baseline predates provenance tracking'],
    };
  }

  const divergences: string[] = [];
  if (recorded.model !== current.model) {
    divergences.push(`model: recorded ${recorded.model}, current ${current.model}`);
  }
  if (recorded.maxIterations !== current.maxIterations) {
    divergences.push(`maxIterations: recorded ${recorded.maxIterations}, current ${current.maxIterations}`);
  }
  if (recorded.thinkingEnabled !== current.thinkingEnabled) {
    divergences.push(
      `thinking: recorded ${recorded.thinkingEnabled ? 'on' : 'off'}, current ${current.thinkingEnabled ? 'on' : 'off'}`,
    );
  }
  if (major(recorded.scaffold.version) !== major(current.scaffold.version)) {
    divergences.push(
      `scaffold major version: recorded ${recorded.scaffold.version}, current ${current.scaffold.version}`,
    );
  }
  const was = recorded.surface ?? DEFAULT_EVAL_SURFACE;
  const now = current.surface ?? DEFAULT_EVAL_SURFACE;
  for (const k of Object.keys(DEFAULT_EVAL_SURFACE) as (keyof EvalSurface)[]) {
    if (was[k] !== now[k]) divergences.push(`${k}: recorded ${String(was[k])}, current ${String(now[k])}`);
  }
  const drift = featureDrift(recorded.scaffold, current.scaffold);
  if (drift.length > 0) {
    divergences.push(
      `scaffold features changed: ${drift
        .map(
          (k) => `${k} ${recorded.scaffold.features[k] ? 'on' : 'off'}→${current.scaffold.features[k] ? 'on' : 'off'}`,
        )
        .join(', ')}`,
    );
  }

  return divergences.length === 0 ? { comparable: true } : { comparable: false, divergences };
}
