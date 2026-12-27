import { describe, it, expect } from 'vitest';
import type { RegisteredTool } from '../../src/agent/tools/shared.js';
import { mapPathArgs, pathMappedTools, toHostPath, toTaskText, type PathMap } from './pathMap.js';

const MAP: PathMap = { hostRoot: '/home/u/tbws/t1/app', taskRoot: '/app' };

function tool(name: string, executor: RegisteredTool['executor']): RegisteredTool {
  return {
    definition: { name, description: name, input_schema: { type: 'object', properties: {} } },
    executor,
    requiresApproval: false,
  } as RegisteredTool;
}

describe('toHostPath', () => {
  it('maps the task root and paths under it', () => {
    expect(toHostPath('/app', MAP)).toBe('/home/u/tbws/t1/app');
    expect(toHostPath('/app/', MAP)).toBe('/home/u/tbws/t1/app/');
    expect(toHostPath('/app/src/x.py', MAP)).toBe('/home/u/tbws/t1/app/src/x.py');
  });

  it('leaves relative paths, other roots and look-alike prefixes alone', () => {
    expect(toHostPath('src/x.py', MAP)).toBe('src/x.py');
    expect(toHostPath('/etc/hosts', MAP)).toBe('/etc/hosts');
    expect(toHostPath('/application/x', MAP)).toBe('/application/x');
  });

  it('accepts a task root written with a trailing slash', () => {
    expect(toHostPath('/app/x', { ...MAP, taskRoot: '/app/' })).toBe('/home/u/tbws/t1/app/x');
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
      path: '/home/u/tbws/t1/app/a',
      files: ['/home/u/tbws/t1/app/b', 'c'],
      image_path: '/home/u/tbws/t1/app/i.png',
      migration_dir: '/home/u/tbws/t1/app/m',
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
    expect(await mappedRead.executor({ path: '/app/a.py' })).toBe('contents of /app/a.py');
    expect(seen[0]).toEqual({ path: '/home/u/tbws/t1/app/a.py' });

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
