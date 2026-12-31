import { describe, it, expect } from 'vitest';
import type { RegisteredTool } from '../../src/agent/tools/shared.js';
import { mapPathArgs, pathMappedTools, toWorkspacePath, toTaskText, type PathMap } from './pathMap.js';

const MAP: PathMap = { hostRoot: '/home/u/tbws/t1/app', taskRoot: '/app' };

function tool(name: string, executor: RegisteredTool['executor']): RegisteredTool {
  return {
    definition: { name, description: name, input_schema: { type: 'object', properties: {} } },
    executor,
    requiresApproval: false,
  } as RegisteredTool;
}

describe('toWorkspacePath', () => {
  it('makes the task root and paths under it relative to the workspace', () => {
    expect(toWorkspacePath('/app', MAP)).toBe('.');
    expect(toWorkspacePath('/app/', MAP)).toBe('.');
    expect(toWorkspacePath('/app/src/x.py', MAP)).toBe('src/x.py');
    expect(toWorkspacePath('/app//src/x.py', MAP)).toBe('src/x.py');
  });

  it('leaves relative paths, other roots and look-alike prefixes alone', () => {
    expect(toWorkspacePath('src/x.py', MAP)).toBe('src/x.py');
    expect(toWorkspacePath('app/x.py', MAP)).toBe('app/x.py');
    expect(toWorkspacePath('/etc/hosts', MAP)).toBe('/etc/hosts');
    expect(toWorkspacePath('/application/x', MAP)).toBe('/application/x');
  });

  it('accepts a task root written with a trailing slash, or one folder down', () => {
    expect(toWorkspacePath('/app/x', { ...MAP, taskRoot: '/app/' })).toBe('x');
    const sub = { ...MAP, taskRoot: '/app/sglang' };
    expect(toWorkspacePath('/app/sglang/python/a.py', sub)).toBe('python/a.py');
    expect(toWorkspacePath('/app/other.py', sub)).toBe('/app/other.py');
  });
});

describe('toTaskText', () => {
  it('spells every mention of the host root as the task root', () => {
    expect(toTaskText('Wrote /home/u/tbws/t1/app/a.py and /home/u/tbws/t1/app/b.py', MAP)).toBe(
      'Wrote /app/a.py and /app/b.py',
    );
  });

  it('never rewrites with an empty or root host path', () => {
    expect(toTaskText('/x', { hostRoot: '/', taskRoot: '/app' })).toBe('/x');
    expect(toTaskText('/x', { hostRoot: '', taskRoot: '/app' })).toBe('/x');
  });
});

describe('mapPathArgs', () => {
  it('maps path-named arguments, including arrays and suffixed names', () => {
    expect(
      mapPathArgs({ path: '/app/a', files: ['/app/b', 'c'], image_path: '/app/i.png', migration_dir: '/app/m' }, MAP),
    ).toEqual({
      path: 'a',
      files: ['b', 'c'],
      image_path: 'i.png',
      migration_dir: 'm',
    });
  });

  it('never touches content-bearing arguments', () => {
    const input = {
      content: '/app/run.sh',
      search: '/app/x',
      replace: '/app/y',
      command: 'ls /app',
      source: '/app/cell',
      profile: '/app/p',
    };
    expect(mapPathArgs(input, MAP)).toEqual(input);
  });
});

describe('pathMappedTools', () => {
  it('maps file tools both ways and leaves container tools alone', async () => {
    const seen: Record<string, unknown>[] = [];
    const read = tool('read_file', async (input) => {
      seen.push(input);
      return `contents of ${String(input.path)}`;
    });
    const run = tool('run_command', async (input) => `ran ${String(input.command)} in /home/u/tbws/t1/app`);
    const registry = new Map([
      ['read_file', read],
      ['run_command', run],
    ]);
    const tools = pathMappedTools([], ['read_file', 'run_command', 'missing'], (n) => registry.get(n), MAP);
    expect(tools.map((t) => t.definition.name)).toEqual(['read_file', 'run_command']);

    const mappedRead = tools.find((t) => t.definition.name === 'read_file')!;
    expect(await mappedRead.executor({ path: '/app/a.py' })).toBe('contents of a.py');
    expect(seen[0]).toEqual({ path: 'a.py' });

    const mappedRun = tools.find((t) => t.definition.name === 'run_command')!;
    expect(mappedRun).toBe(run);
  });

  it('wraps a tool already chosen for extraTools instead of the registry copy', async () => {
    const chosen = tool('read_file', async () => 'chosen /home/u/tbws/t1/app');
    const registryCopy = tool('read_file', async () => 'registry');
    const [mapped] = pathMappedTools([chosen], ['read_file'], () => registryCopy, MAP);
    expect(await mapped.executor({})).toBe('chosen /app');
  });
});
