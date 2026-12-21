import type { RegisteredTool } from '../../src/agent/tools/shared.js';
import { SHELL_GUARD_TOOLS } from './shellGuard.js';

/**
 * Keep a SWE task's shell off the internet (#643).
 *
 * The task shell had full network access, and the fix for every SWE-bench task
 * is public. On Lite-300 (muse-glimmer-1.5:30b, 1f819125) the agent fetched
 * from GitHub or the Django tracker in 42 of 300 runs, and 34 of those resolved.
 * In sphinx-7686 it curl'd generate.py from the release that carries the fix
 * and reproduced all 38 added lines of the gold patch. #507 closed the git-
 * history route to the fix; this closes the network route.
 *
 * Two layers, because the first alone tells a model how to get around it:
 *   1. The shell's environment sends every proxy-aware client (curl, wget, git,
 *      pip, uv, Python's urllib and requests) to a closed local port, and turns
 *      off pip's index and uv's network outright. Loopback stays reachable.
 *   2. run_command refuses a command that runs a network client on an external
 *      URL, before it runs, and says why -- so `curl --noproxy '*' https://...`
 *      is stopped too, and the model stops trying instead of retrying.
 *
 * A determined program can still open a raw socket; this is a default that
 * removes the easy routes, not a sandbox. Task environments are built before
 * the agent starts, so setup is unaffected.
 */

/** A local port with nothing listening: connections fail at once. */
export const DEAD_PROXY = 'http://127.0.0.1:9';
export const LOOPBACK_HOSTS = 'localhost,127.0.0.1,::1';

/**
 * The variables set in the task shell. Lowercase names first: curl reads only
 * `http_proxy` for http:// URLs, and Windows keeps one spelling per name.
 */
export const NETWORK_BLOCK_VARS: Readonly<Record<string, string>> = {
  http_proxy: DEAD_PROXY,
  https_proxy: DEAD_PROXY,
  all_proxy: DEAD_PROXY,
  no_proxy: LOOPBACK_HOSTS,
  PIP_NO_INDEX: '1',
  UV_OFFLINE: '1',
};

/**
 * Set `key` under the spelling `env` already uses. Windows keys are case-
 * insensitive and ShellSession merges this env over process.env, so a new
 * spelling beside an inherited one would give the child both.
 */
function setVar(env: Record<string, string>, key: string, value: string, platform: NodeJS.Platform): void {
  if (platform === 'win32') {
    const existing = Object.keys(env).find((k) => k.toUpperCase() === key.toUpperCase());
    env[existing ?? key] = value;
    return;
  }
  // POSIX keys are case-sensitive and clients differ in which case they read.
  env[key] = value;
  if (key !== key.toUpperCase()) env[key.toUpperCase()] = value;
}

/** The task shell's environment: `base` with outbound network access turned off. */
export function blockNetworkEnv(
  base: Record<string, string | undefined>,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (typeof v === 'string') env[k] = v;
  for (const [k, v] of Object.entries(NETWORK_BLOCK_VARS)) setVar(env, k, v, platform);
  return env;
}

// Programs and calls whose job is fetching. A URL alone is not enough:
// `grep -rn "https://github.com" docs/` only reads local files. HTTP libraries
// (requests, httpx) are left to the proxy layer: the requests tasks build and
// send requests to example.com as part of reproducing their bug, and refusing
// those (2 of 300 Muse runs did) would differ from the plain connection error
// the proxy gives.
const NETWORK_CLIENT =
  /(^|[\s;&|(`'"])(curl|wget|aria2c|httpie|http|nc|ncat|telnet|ssh|scp|rsync|ftp|lynx|links|w3m|Invoke-WebRequest|Invoke-RestMethod|iwr|irm)(?=$|[\s;&|)'"])|\bgit\s+(clone|fetch|pull|ls-remote|remote\s+add|submodule)\b|\b(pip3?|uv|poetry|conda|npm|yarn)\s+(install|download|add|pip\s+install)\b|\b(urlopen|urlretrieve)\b/i;

// http(s)/ftp/git URLs, capturing the host.
const URL_HOST = /\b(?:https?|ftp|git|ssh):\/\/(?:[^\s/@'"]*@)?(\[[^\]]+\]|[^\s/:'"?#)]+)/gi;

function isLoopback(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '::1' || h === '0.0.0.0' || /^127\./.test(h) || h.endsWith('.localhost');
}

/** The first external host this command would fetch from, or null. */
export function externalFetchHost(command: string): string | null {
  if (!NETWORK_CLIENT.test(command)) return null;
  for (const m of command.matchAll(URL_HOST)) {
    if (!isLoopback(m[1])) return m[1];
  }
  return null;
}

/** What the agent sees instead of the command's output. */
export function networkRefusal(host: string): string {
  return (
    `[harness] Not run: this command fetches from ${host}, and network access is off in benchmark runs. ` +
    `Work from the repository and its installed dependencies.`
  );
}

/**
 * `tools` with run_command / run_tests wrapped to refuse external fetches.
 * Wrap after the shell guard: the refusal then happens before the guarded
 * command would run. Falls back to `find` for a tool not among `tools`.
 */
export function networkGuardTools(
  tools: readonly RegisteredTool[],
  find: (name: string) => RegisteredTool | undefined,
): RegisteredTool[] {
  const byName = new Map(tools.map((t) => [t.definition.name, t]));
  for (const name of SHELL_GUARD_TOOLS) {
    const tool = byName.get(name) ?? find(name);
    if (!tool) continue;
    byName.set(name, {
      ...tool,
      executor: async (input, context) => {
        const command = typeof input.command === 'string' ? input.command : '';
        const host = command ? externalFetchHost(command) : null;
        return host ? networkRefusal(host) : tool.executor(input, context);
      },
    });
  }
  return [...byName.values()];
}
