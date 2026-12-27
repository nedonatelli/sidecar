// ---------------------------------------------------------------------------
// Terminal-Bench path mapping (#664).
//
// A task's files live in the container at its work directory (`/app` for most
// tasks). The runner bind-mounts a host copy of that directory into the
// container, and SideCar's file tools work on the host copy. The two sides see
// the same files under different absolute paths: `/app/src/x.py` in the
// container is `<hostRoot>/src/x.py` on the host.
//
// Instructions and command output name the container path, so the model does
// too. These wrappers translate a file tool's path arguments from the
// container's spelling to the host's before the tool runs, and translate the
// host root back to the container's in what the tool returns. The model only
// ever sees container paths. Commands need no mapping: they run inside the
// container, where `/app` is real.
// ---------------------------------------------------------------------------

import type { RegisteredTool } from '../../src/agent/tools/shared.js';

export interface PathMap {
  /** The host directory the file tools work in, e.g. /home/u/tbws/task/app. */
  hostRoot: string;
  /** The same directory as the container sees it, e.g. /app. */
  taskRoot: string;
}

/** Tools that run in the container: their paths are already right. */
export const CONTAINER_TOOLS: ReadonlySet<string> = new Set(['run_command', 'run_tests']);

/**
 * Argument names that hold a path: `path`, `file`, `files` and names ending
 * in them (`image_path`, `migration_dir`). Content-bearing fields (`content`,
 * `search`, `replace`, `command`, a notebook cell's `source`) never match, so
 * a file whose text mentions `/app/...` is written byte for byte.
 */
const PATH_KEY = /(^|_)(path|paths|file|files|dir|directory|cwd|root)$/i;

function trimSlash(p: string): string {
  return p.length > 1 ? p.replace(/\/+$/, '') : p;
}

/** `value` with a leading task root swapped for the host root; anything else unchanged. */
export function toHostPath(value: string, map: PathMap): string {
  const task = trimSlash(map.taskRoot);
  const host = trimSlash(map.hostRoot);
  if (value === task) return host;
  if (value.startsWith(`${task}/`)) return host + value.slice(task.length);
  return value;
}

/** `text` with every mention of the host root spelled as the task root. */
export function toTaskText(text: string, map: PathMap): string {
  const host = trimSlash(map.hostRoot);
  if (!host || host === '/') return text;
  return text.split(host).join(trimSlash(map.taskRoot));
}

/** `input` with its path arguments translated to the host. Other fields are untouched. */
export function mapPathArgs(input: Record<string, unknown>, map: PathMap): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (!PATH_KEY.test(key)) out[key] = value;
    else if (typeof value === 'string') out[key] = toHostPath(value, map);
    else if (Array.isArray(value)) out[key] = value.map((v) => (typeof v === 'string' ? toHostPath(v, map) : v));
    else out[key] = value;
  }
  return out;
}

/**
 * Path-mapped copies of the offered tools. Takes the tools already chosen for
 * extraTools and wraps them in place; adds a mapped copy of every other offered
 * tool. Tools in CONTAINER_TOOLS pass through unchanged.
 */
export function pathMappedTools(
  chosen: RegisteredTool[],
  offeredNames: readonly string[],
  find: (name: string) => RegisteredTool | undefined,
  map: PathMap,
): RegisteredTool[] {
  const byName = new Map(chosen.map((t) => [t.definition.name, t]));
  for (const name of offeredNames) {
    if (!byName.has(name)) {
      const tool = find(name);
      if (tool) byName.set(name, tool);
    }
  }
  return [...byName.values()].map((tool) => {
    if (CONTAINER_TOOLS.has(tool.definition.name)) return tool;
    return {
      ...tool,
      executor: async (input, context) => toTaskText(await tool.executor(mapPathArgs(input, map), context), map),
    };
  });
}
