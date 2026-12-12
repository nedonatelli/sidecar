import type { ContextProviderConfig, ContextProviderResult, ContextIssue } from './types.js';
import { fetchGitHubIssues } from './providers/github.js';
import { fetchLinearIssues } from './providers/linear.js';
import { fetchJiraIssues } from './providers/jira.js';
import { fetchBitbucketPRs } from './providers/bitbucket.js';
import { detectInjection, fenceContent } from '../agent/injectionGuard.js';

const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
/**
 * How long a network failure or timeout is kept. Not cached at all, every
 * prompt would wait the full fetch timeout while a tracker is down; cached for
 * the full TTL, one blip showed "fetch failed" in every prompt for 5 minutes
 * (#568).
 */
const NETWORK_ERROR_TTL_MS = 60 * 1000;
const FETCH_TIMEOUT_MS = 10_000;

interface CacheEntry {
  result: ContextProviderResult;
  fetchedAt: number;
  ttl: number;
}

/**
 * How long to keep a result, or null to not keep it. Each provider reports a
 * thrown fetch (network error, timeout, abort) as "<Provider> fetch failed:";
 * other errors are configuration or API answers that a retry will not change.
 */
function cacheTtl(result: ContextProviderResult, turnSignal?: AbortSignal): number | null {
  if (!result.error) return CACHE_TTL_MS;
  // Stopped by the user: says nothing about the tracker (#568).
  if (turnSignal?.aborted) return null;
  return /\bfetch failed:/.test(result.error) ? NETWORK_ERROR_TTL_MS : CACHE_TTL_MS;
}

/**
 * A signal that aborts on the turn's cancellation OR after FETCH_TIMEOUT_MS.
 * A connected-but-hung issue tracker would otherwise wedge prompt assembly for
 * undici's ~5-minute default with the UI stuck spinning and uncancellable.
 */
function fetchSignal(turnSignal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  return turnSignal ? AbortSignal.any([turnSignal, timeout]) : timeout;
}

function cacheKey(cfg: ContextProviderConfig): string {
  return `${cfg.type}:${cfg.baseUrl ?? ''}:${cfg.project ?? ''}:${cfg.filter}`;
}

function formatIssue(issue: ContextIssue): string {
  const parts: string[] = [`- **${issue.id}** ${issue.title} [${issue.status}]`];
  const meta: string[] = [];
  if (issue.priority) meta.push(`Priority: ${issue.priority}`);
  if (issue.labels?.length) meta.push(`Labels: ${issue.labels.join(', ')}`);
  if (issue.updatedAt) meta.push(`Updated: ${issue.updatedAt}`);
  if (meta.length) parts.push(`  ${meta.join(' · ')}`);
  if (issue.body) parts.push(`  ${issue.body.replace(/\n/g, ' ')}`);
  if (issue.url) parts.push(`  ${issue.url}`);
  return parts.join('\n');
}

/**
 * Format a list of provider results into the `## Active Issues` prompt block.
 * Returns an empty string when there are no results to inject (all providers
 * returned empty issue lists without errors).
 */
export function formatActiveIssues(results: ContextProviderResult[]): string {
  const sections: string[] = [];
  for (const result of results) {
    if (result.error) {
      sections.push(`### ${result.providerLabel}\n⚠️ ${result.error}`);
    } else if (result.issues.length > 0) {
      // Anyone who can open an issue on the tracker writes these titles and
      // bodies, and they go into the system prompt, so each one is screened
      // like a retrieved document: one that reads as instructions is fenced.
      // The screen reads the text as written; formatIssue folds the body onto
      // one line, which hides a pattern that must start a line (`SYSTEM:`).
      const lines = result.issues
        .map((issue) => {
          const formatted = formatIssue(issue);
          const written = [issue.title, issue.body ?? ''].join('\n');
          return detectInjection(written).length > 0 ? fenceContent(formatted, result.providerLabel) : formatted;
        })
        .join('\n');
      sections.push(`### ${result.providerLabel}\n${lines}`);
    }
  }
  if (sections.length === 0) return '';
  return `## Active Issues\n\n${sections.join('\n\n')}`;
}

export class ContextProviderManager {
  private cache = new Map<string, CacheEntry>();
  private fetchFn: typeof fetch;

  constructor(
    private readonly configs: ContextProviderConfig[],
    fetchFn?: typeof fetch,
    private readonly workspacePath = '',
  ) {
    this.fetchFn = fetchFn ?? fetch;
  }

  /** Fetch from all configured providers (parallel), respecting cache TTL. */
  async fetchAll(turnSignal?: AbortSignal): Promise<ContextProviderResult[]> {
    if (this.configs.length === 0) return [];

    const now = Date.now();
    const tasks = this.configs.map(async (cfg): Promise<ContextProviderResult> => {
      const key = cacheKey(cfg);
      const cached = this.cache.get(key);
      if (cached && now - cached.fetchedAt < cached.ttl) {
        return cached.result;
      }
      const result = await this.fetchOne(cfg, turnSignal);
      const ttl = cacheTtl(result, turnSignal);
      if (ttl === null) this.cache.delete(key);
      else this.cache.set(key, { result, fetchedAt: Date.now(), ttl });
      return result;
    });

    return Promise.all(tasks);
  }

  /** Fetch from a single provider config. */
  private fetchOne(cfg: ContextProviderConfig, turnSignal?: AbortSignal): Promise<ContextProviderResult> {
    const signal = fetchSignal(turnSignal);
    switch (cfg.type) {
      case 'github':
        return fetchGitHubIssues(cfg, this.workspacePath, this.fetchFn, signal);
      case 'linear':
        return fetchLinearIssues(cfg, this.fetchFn, signal);
      case 'jira':
        return fetchJiraIssues(cfg, this.fetchFn, signal);
      case 'bitbucket':
        return fetchBitbucketPRs(cfg, this.fetchFn, signal);
    }
  }

  /** Fetch all providers and return the formatted `## Active Issues` block. */
  async buildPromptBlock(turnSignal?: AbortSignal): Promise<string> {
    const results = await this.fetchAll(turnSignal);
    return formatActiveIssues(results);
  }

  /** Invalidate all cached entries (e.g. on config change). */
  invalidate(): void {
    this.cache.clear();
  }
}
