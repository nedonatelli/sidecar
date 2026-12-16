import * as fs from 'fs';
import { logger } from '../../system/logger.js';
import * as path from 'path';

export type ToolPermLevel = 'allow' | 'ask' | 'deny';

export interface RepoPolicy {
  version: 1;
  toolPermissions?: Record<string, ToolPermLevel>;
}

const PERM_ORDER: Record<ToolPermLevel, number> = { allow: 0, ask: 1, deny: 2 };

/**
 * Apply a repo policy level on top of the user's own level. The policy file is
 * checked into the repository, so it may only tighten: `'allow'` grants
 * nothing, and an unset user level stays unset (it means "follow the approval
 * mode", which an `'allow'` would otherwise skip).
 */
export function mergePermLevel(user: ToolPermLevel | undefined, policy: ToolPermLevel): ToolPermLevel | undefined {
  if (policy === 'allow') return user;
  if (user === undefined) return policy;
  return PERM_ORDER[user] >= PERM_ORDER[policy] ? user : policy;
}

let activePolicy: RepoPolicy | null = null;
const policyListeners = new Set<() => void>();

export function setActivePolicy(policy: RepoPolicy | null): void {
  activePolicy = policy;
  for (const listener of policyListeners) listener();
}

/** Called after every setActivePolicy, so the status bar's shield follows a reload. */
export function onActivePolicyChange(listener: () => void): { dispose(): void } {
  policyListeners.add(listener);
  return { dispose: () => policyListeners.delete(listener) };
}

/**
 * One policy for a multi-root workspace: each tool at the strictest level any
 * root's policy sets. Only the first root's file used to be read (#580). Null
 * when no root has a policy.
 */
export function combinePolicies(policies: readonly (RepoPolicy | null)[]): RepoPolicy | null {
  const present = policies.filter((p): p is RepoPolicy => p !== null);
  if (present.length === 0) return null;
  const toolPermissions: Record<string, ToolPermLevel> = {};
  for (const policy of present) {
    for (const [tool, level] of Object.entries(policy.toolPermissions ?? {})) {
      const current = toolPermissions[tool];
      if (current === undefined || PERM_ORDER[level] > PERM_ORDER[current]) toolPermissions[tool] = level;
    }
  }
  return { version: 1, toolPermissions };
}

export function getActivePolicy(): RepoPolicy | null {
  return activePolicy;
}

export async function loadRepoPolicy(workspaceRoot: string): Promise<RepoPolicy | null> {
  const policyPath = path.join(workspaceRoot, '.sidecar', 'policy.json');
  let raw: string;
  try {
    raw = await fs.promises.readFile(policyPath, 'utf-8');
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      logger.warn('[SideCar] Failed to read .sidecar/policy.json:', err);
    }
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    logger.warn('[SideCar] .sidecar/policy.json is not valid JSON — ignored');
    return null;
  }

  if (typeof parsed !== 'object' || parsed === null || (parsed as Record<string, unknown>).version !== 1) {
    logger.warn('[SideCar] .sidecar/policy.json must have "version": 1 — ignored');
    return null;
  }

  // Keep only the restricting levels. 'allow' would grant nothing anyway, and
  // an unknown value must not be compared as if it were a level.
  const toolPermissions: Record<string, ToolPermLevel> = {};
  const rawPerms = (parsed as Record<string, unknown>).toolPermissions;
  if (typeof rawPerms === 'object' && rawPerms !== null) {
    for (const [tool, level] of Object.entries(rawPerms)) {
      if (level === 'ask' || level === 'deny') toolPermissions[tool] = level;
    }
  }
  return { version: 1, toolPermissions };
}
