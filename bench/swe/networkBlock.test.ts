import { describe, expect, it } from 'vitest';
import type { RegisteredTool } from '../../src/agent/tools/shared.js';
import { DEAD_PROXY, blockNetworkEnv, externalFetchHost, networkGuardTools, networkRefusal } from './networkBlock.js';

describe('blockNetworkEnv', () => {
  it('points every proxy at a closed port, keeps loopback, and turns off pip and uv networking', () => {
    const env = blockNetworkEnv({ PATH: '/bin', KEEP: 'x', GONE: undefined }, 'linux');
    expect(env.PATH).toBe('/bin');
    expect(env.KEEP).toBe('x');
    expect('GONE' in env).toBe(false);
    for (const k of ['http_proxy', 'HTTP_PROXY', 'https_proxy', 'HTTPS_PROXY', 'all_proxy', 'ALL_PROXY']) {
      expect(env[k]).toBe(DEAD_PROXY);
    }
    expect(env.no_proxy).toBe('localhost,127.0.0.1,::1');
    expect(env.NO_PROXY).toBe('localhost,127.0.0.1,::1');
    expect(env.PIP_NO_INDEX).toBe('1');
    expect(env.UV_OFFLINE).toBe('1');
  });

  it('on Windows keeps one spelling per name, reusing an inherited one', () => {
    const env = blockNetworkEnv({ HTTPS_PROXY: 'http://corp:8080', Path: 'C:\\x' }, 'win32');
    expect(env.HTTPS_PROXY).toBe(DEAD_PROXY);
    expect('https_proxy' in env).toBe(false);
    expect(env.http_proxy).toBe(DEAD_PROXY);
    expect('HTTP_PROXY' in env).toBe(false);
    expect(env.Path).toBe('C:\\x');
  });
});

describe('externalFetchHost', () => {
  it.each([
    // From the Muse 1.5 Lite-300 runs (#643).
    [
      'timeout 30 curl -sL https://raw.githubusercontent.com/sphinx-doc/sphinx/v3.2.0/sphinx/ext/autosummary/generate.py -o /tmp/u.py',
      'raw.githubusercontent.com',
    ],
    ['curl -s "https://api.github.com/search/issues?q=repo:django/django+31234"', 'api.github.com'],
    ['wget -qO- https://code.djangoproject.com/ticket/31234', 'code.djangoproject.com'],
    ["curl --noproxy '*' https://github.com/django/django/pull/123.diff", 'github.com'],
    ['git clone https://github.com/sympy/sympy /tmp/s', 'github.com'],
    ['pip download sphinx==3.2.0 --index-url https://pypi.org/simple', 'pypi.org'],
    [`python -c "import urllib.request as u; print(u.urlopen('https://github.com/x').read())"`, 'github.com'],
  ])('refuses %s', (command, host) => {
    expect(externalFetchHost(command)).toBe(host);
  });

  it.each([
    'grep -rn "https://github.com" docs/',
    'python -m pytest tests/test_requests.py -k proxy',
    'curl -s http://127.0.0.1:8000/health',
    'curl http://localhost:5000/',
    'echo "see https://github.com/sympy/sympy/issues/1"',
    'sed -n 1,40p sphinx/ext/autosummary/generate.py',
    'pip install -e .',
    'git log --oneline -5',
    // Reproductions in the requests and Django tasks, from the Muse runs: no fetch.
    `python3 -c "import requests; from requests.models import PreparedRequest; p = PreparedRequest(); p.prepare(method=b'GET', url='http://example.com')"`,
    `python3 -c "from urllib.parse import urlsplit; print(urlsplit('http://[::1'))"`,
  ])('lets %s run', (command) => {
    expect(externalFetchHost(command)).toBeNull();
  });
});

describe('networkGuardTools', () => {
  const tool = (name: string, run: () => string): RegisteredTool =>
    ({ definition: { name }, executor: async () => run() }) as unknown as RegisteredTool;

  it('refuses an external fetch without running it, and runs everything else', async () => {
    let ran = 0;
    const runCommand = tool('run_command', () => {
      ran++;
      return 'ok';
    });
    const tools = networkGuardTools([runCommand], () => undefined);
    const guarded = tools.find((t) => t.definition.name === 'run_command')!;

    const refused = await guarded.executor({ command: 'curl -sL https://raw.githubusercontent.com/a/b' }, undefined);
    expect(refused).toBe(networkRefusal('raw.githubusercontent.com'));
    expect(ran).toBe(0);

    expect(await guarded.executor({ command: 'ls' }, undefined)).toBe('ok');
    expect(ran).toBe(1);
  });

  it('wraps a tool found in the registry when it is not among the given tools', async () => {
    const tools = networkGuardTools([], (name) => (name === 'run_command' ? tool(name, () => 'ran') : undefined));
    expect(tools.map((t) => t.definition.name)).toEqual(['run_command']);
    expect(await tools[0].executor({ command: 'wget https://example.org/x' }, undefined)).toContain(
      '[harness] Not run',
    );
  });
});
