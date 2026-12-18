import { describe, it, expect, vi, beforeEach } from 'vitest';

// `vi.mock` is hoisted above imports at transform time, so any variables
// the factory closes over must also be hoisted — use `vi.hoisted` for
// the mock functions, otherwise the factory runs before the `const`
// declarations and hits a temporal-dead-zone error.
const { mockGet, mockUpdate, mockApplyBackendProfile, mockInspect, mockGetExtension } = vi.hoisted(() => ({
  mockInspect: vi.fn(),
  mockGetExtension: vi.fn(),
  mockGet: vi.fn(),
  mockUpdate: vi.fn(),
  mockApplyBackendProfile: vi.fn(),
}));

// Minimal vscode mock — only the surfaces the settings tools touch.
vi.mock('vscode', () => ({
  workspace: {
    getConfiguration: () => ({
      get: mockGet,
      update: mockUpdate,
      inspect: mockInspect,
    }),
  },
  extensions: { getExtension: mockGetExtension },
  ConfigurationTarget: {
    Global: 1,
    Workspace: 2,
    WorkspaceFolder: 3,
  },
}));

// Fake profile list + applyBackendProfile — we don't want to drag in
// real SecretStorage bootstrapping for a unit test. The tool offers the menu
// list, which leaves out hidden profiles such as Kickstand.
vi.mock('../../config/settings.js', () => ({
  MENU_BACKEND_PROFILES: [
    {
      id: 'local-ollama',
      name: 'Local Ollama',
      provider: 'ollama',
      baseUrl: 'http://localhost:11434',
      defaultModel: 'qwen2.5-coder:7b',
      secretKey: null,
    },
    {
      id: 'anthropic',
      name: 'Anthropic Claude',
      provider: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      defaultModel: 'claude-sonnet-4-6',
      secretKey: 'sidecar.profileKey.anthropic',
    },
    {
      id: 'openai',
      name: 'OpenAI',
      provider: 'openai',
      baseUrl: 'https://api.openai.com',
      defaultModel: 'gpt-4o',
      secretKey: 'sidecar.profileKey.openai',
    },
  ],
  applyBackendProfile: mockApplyBackendProfile,
}));

import { readFileSync } from 'fs';
import { switchBackend, getSetting, updateSetting, updateSettingDef, getDeniedSettingKeys } from './settings.js';
import { isExampleReplay } from '../executor/exampleReplayGuard.js';

describe('settings tools', () => {
  beforeEach(() => {
    mockGet.mockReset();
    mockUpdate.mockReset();
    mockApplyBackendProfile.mockReset();
    mockInspect.mockReset();
    mockGetExtension.mockReset();
  });

  // Against the real package.json: the point is which keys a model is offered.
  describe('finding and checking keys in the contributed settings (#543)', () => {
    beforeEach(() => {
      mockGetExtension.mockReturnValue({ packageJSON: JSON.parse(readFileSync('package.json', 'utf-8')) });
    });

    it.each(['context window', 'context length', 'context', 'num_ctx'])(
      'a search for "%s" offers the key that sizes the window',
      async (search) => {
        expect(await getSetting({ search })).toContain('- ollama.numCtx = null (number or null, default null)');
      },
    );

    it('shows contextLimit beside it, pointing to the window setting', async () => {
      const line = (await getSetting({ search: 'context length' }))
        .split('\n')
        .find((l) => l.includes('contextLimit ='));
      expect(line).toContain('sidecar.ollama.numCtx');
    });

    it('shows current values, redacts secrets and marks keys the agent cannot change', async () => {
      mockGet.mockImplementation((key: string) => (key === 'webSearch.apiKey' ? 'tvly-SECRET123' : undefined));
      const out = await getSetting({ search: 'webSearch.apiKey' });
      expect(out).not.toContain('SECRET123');
      expect(out).toMatch(/- webSearch\.apiKey = "\[redacted\]".*only the user can change it/);
    });

    it('answers an unknown key with the nearest ones', async () => {
      const out = await getSetting({ key: 'contextLength' });
      expect(out).toContain('No such setting: "sidecar.contextLength"');
      expect(out).toContain('ollama.numCtx');
    });

    it('offers nothing for a key that only shares a word with real ones', async () => {
      const out = await updateSetting({ key: 'turboMode', value: true });
      expect(out).toContain('No such setting: "sidecar.turboMode"');
      expect(out).toContain('do not change a different setting');
      expect(out).not.toContain('- ');
    });

    it('a search for a setting that does not exist says so before listing partial matches', async () => {
      const out = await getSetting({ search: 'turboMode' });
      expect(out).toMatch(/^No setting matches all of "turboMode"/);
      expect(out).toContain('do not change a different one instead');
      expect(out).toContain('match only some of the words');
    });

    it('reports the default of a setting with no value', async () => {
      mockGet.mockReturnValue(undefined);
      expect(await getSetting({ key: 'ollama.numCtx' })).toBe('sidecar.ollama.numCtx = null');
    });

    it('the call a "64k context" request leads to is not refused as a copied example', () => {
      const input = { key: 'ollama.numCtx', value: 65536 };
      expect(isExampleReplay('update_setting', input, updateSettingDef.description)).toBe(false);
    });

    it('a settings object such as mcpServer is readable though no single key declares it', async () => {
      mockGet.mockReturnValue({ enabled: false });
      expect(await getSetting({ key: 'mcpServer' })).toContain('"enabled":false');
    });

    it('does not write an unknown key', async () => {
      const out = await updateSetting({ key: 'num_ctx', value: 65536 });
      expect(out).toContain('No such setting');
      expect(out).toContain('ollama.numCtx');
      expect(mockUpdate).not.toHaveBeenCalled();
    });

    it.each([
      ['sidecar.ollama.numCtx', '65536', 'ollama.numCtx', 65536],
      ['enableMermaid', 'false', 'enableMermaid', false],
      ['chatDensity', 'compact', 'chatDensity', 'compact'],
    ])('writes %s = %j with the type the setting declares', async (key, value, storedKey, stored) => {
      expect(await updateSetting({ key, value })).toContain('Change is persistent');
      expect(mockUpdate).toHaveBeenCalledWith(storedKey, stored, 1);
    });

    it('says when a workspace value overrides the change', async () => {
      mockInspect.mockReturnValue({ workspaceValue: 131072 });
      const out = await updateSetting({ key: 'ollama.numCtx', value: 65536 });
      expect(out).toContain('NO EFFECT');
      expect(out).toContain('131072');
    });
  });

  // -------------------------------------------------------------------------
  // switch_backend
  // -------------------------------------------------------------------------
  describe('switch_backend', () => {
    it('resolves a known profile by id and applies it', async () => {
      mockApplyBackendProfile.mockResolvedValue({
        status: 'applied',
        message: 'Switched to Anthropic Claude (claude-sonnet-4-6)',
      });
      const out = await switchBackend({ profile: 'anthropic' });
      expect(out).toBe('Switched to Anthropic Claude (claude-sonnet-4-6)');
      expect(mockApplyBackendProfile).toHaveBeenCalledTimes(1);
      expect(mockApplyBackendProfile).toHaveBeenCalledWith(expect.objectContaining({ id: 'anthropic' }));
    });

    it('passes through missing-key status so the agent can tell the user to set the key', async () => {
      mockApplyBackendProfile.mockResolvedValue({
        status: 'missing-key',
        message:
          'Switched to Anthropic Claude, but no API key is stored for this profile yet. Run "SideCar: Set API Key" to set it, then switch again.',
      });
      const out = await switchBackend({ profile: 'anthropic' });
      expect(out).toContain('no API key is stored');
      expect(out).toContain('Set API Key');
    });

    it('rejects unknown profile ids and lists known profiles', async () => {
      const out = await switchBackend({ profile: 'bogus-backend' });
      expect(out).toContain('Unknown backend profile');
      expect(out).toContain('local-ollama');
      expect(out).toContain('anthropic');
      expect(out).toContain('openai');
      expect(out).not.toContain('kickstand');
      expect(mockApplyBackendProfile).not.toHaveBeenCalled();
    });

    it('does not offer a hidden profile', async () => {
      expect(await switchBackend({ profile: 'kickstand' })).toContain('Unknown backend profile');
      expect(mockApplyBackendProfile).not.toHaveBeenCalled();
    });

    it('resolves the openai profile', async () => {
      mockApplyBackendProfile.mockResolvedValue({
        status: 'applied',
        message: 'Switched to OpenAI (gpt-4o)',
      });
      const out = await switchBackend({ profile: 'openai' });
      expect(out).toBe('Switched to OpenAI (gpt-4o)');
      expect(mockApplyBackendProfile).toHaveBeenCalledWith(expect.objectContaining({ id: 'openai' }));
    });

    it('rejects empty profile id', async () => {
      const out = await switchBackend({ profile: '' });
      expect(out).toContain('profile id is required');
      expect(mockApplyBackendProfile).not.toHaveBeenCalled();
    });

    it('handles applyBackendProfile throwing', async () => {
      mockApplyBackendProfile.mockRejectedValue(new Error('SecretStorage not initialized'));
      const out = await switchBackend({ profile: 'anthropic' });
      expect(out).toContain('Failed to switch backend');
      expect(out).toContain('SecretStorage not initialized');
    });
  });

  // -------------------------------------------------------------------------
  // get_setting
  // -------------------------------------------------------------------------
  describe('get_setting', () => {
    it('returns the current value formatted as JSON', async () => {
      mockGet.mockReturnValue('compact');
      const out = await getSetting({ key: 'chatDensity' });
      expect(out).toBe('sidecar.chatDensity = "compact"');
    });

    it('handles numeric values', async () => {
      mockGet.mockReturnValue(20);
      const out = await getSetting({ key: 'dailyBudget' });
      expect(out).toBe('sidecar.dailyBudget = 20');
    });

    it('handles boolean values', async () => {
      mockGet.mockReturnValue(true);
      const out = await getSetting({ key: 'enableMermaid' });
      expect(out).toBe('sidecar.enableMermaid = true');
    });

    it('handles dotted namespace keys like jsDocSync.enabled', async () => {
      mockGet.mockReturnValue(false);
      const out = await getSetting({ key: 'jsDocSync.enabled' });
      expect(out).toBe('sidecar.jsDocSync.enabled = false');
    });

    it('reports not-configured when value is undefined', async () => {
      mockGet.mockReturnValue(undefined);
      const out = await getSetting({ key: 'doesNotExist' });
      expect(out).toContain('not configured');
    });

    it('refuses to read apiKey', async () => {
      const out = await getSetting({ key: 'apiKey' });
      expect(out).toContain('secret');
      expect(out).toContain('SecretStorage');
      expect(mockGet).not.toHaveBeenCalled();
    });

    it('refuses to read fallbackApiKey', async () => {
      const out = await getSetting({ key: 'fallbackApiKey' });
      expect(out).toContain('secret');
      expect(mockGet).not.toHaveBeenCalled();
    });

    it('rejects empty key', async () => {
      const out = await getSetting({ key: '' });
      expect(out).toContain('key is required');
    });

    // get_setting needs no approval and its result goes to the provider, so
    // every credential the settings hold -- not just the main API key -- must
    // come back redacted, top-level or nested.
    it.each([
      ['webSearch.apiKey', 'tvly-SECRET123'],
      ['zotero.apiKey', 'zot-SECRET123'],
      ['mcpServer.authToken', 'bearer-SECRET123'],
    ])('redacts the credential setting %s', async (key, secret) => {
      mockGet.mockReturnValue(secret);
      const out = await getSetting({ key });
      expect(out).not.toContain(secret);
      expect(out).toContain('[redacted]');
    });

    it('redacts credentials nested inside an object setting', async () => {
      mockGet.mockReturnValue({ enabled: true, requireAuth: true, authToken: 'bearer-SECRET123', port: 3999 });
      const out = await getSetting({ key: 'mcpServer' });
      expect(out).not.toContain('SECRET123');
      expect(out).toContain('"requireAuth":true');
      expect(out).toContain('"port":3999');
    });

    it('redacts every env/header value of MCP servers but keeps their names', async () => {
      mockGet.mockReturnValue({
        github: { command: 'npx', args: ['gh-mcp'], env: { GITHUB_TOKEN: 'ghp_SECRET123' } },
        remote: { url: 'https://x', headers: { 'X-Custom': 'SECRET123' } },
      });
      const out = await getSetting({ key: 'mcpServers' });
      expect(out).not.toContain('SECRET123');
      expect(out).toContain('GITHUB_TOKEN');
      expect(out).toContain('"command":"npx"');
    });

    it('redacts passwords inside connection strings', async () => {
      mockGet.mockReturnValue([{ name: 'db', url: 'postgres://admin:hunter2@db.local:5432/app' }]);
      const out = await getSetting({ key: 'databases.profiles' });
      expect(out).not.toContain('hunter2');
      expect(out).toMatch(/\[redacted\]|\[REDACTED:/);
    });
  });

  // -------------------------------------------------------------------------
  // update_setting
  // -------------------------------------------------------------------------
  describe('update_setting', () => {
    it('writes an allowed key to global (user) scope', async () => {
      mockUpdate.mockResolvedValue(undefined);
      const out = await updateSetting({ key: 'dailyBudget', value: 20 });
      expect(mockUpdate).toHaveBeenCalledWith('dailyBudget', 20, 1); // ConfigurationTarget.Global === 1
      expect(out).toContain('Updated sidecar.dailyBudget = 20');
      expect(out).toContain('persistent');
    });

    it('handles dotted namespace keys like promptPruning.enabled', async () => {
      mockUpdate.mockResolvedValue(undefined);
      const out = await updateSetting({ key: 'promptPruning.enabled', value: false });
      expect(mockUpdate).toHaveBeenCalledWith('promptPruning.enabled', false, 1);
      expect(out).toContain('Updated sidecar.promptPruning.enabled');
    });

    it('refuses every key on the security denylist', async () => {
      for (const k of getDeniedSettingKeys()) {
        mockUpdate.mockReset();
        const out = await updateSetting({ key: k, value: 'anything' });
        expect(out).toContain('security denylist');
        expect(mockUpdate).not.toHaveBeenCalled();
      }
    });

    it('blocks secrets specifically', async () => {
      for (const k of ['apiKey', 'fallbackApiKey']) {
        const out = await updateSetting({ key: k, value: 'sk-leaked' });
        expect(out).toContain('denylist');
      }
      expect(mockUpdate).not.toHaveBeenCalled();
    });

    it('blocks backend identity keys — must use switch_backend', async () => {
      for (const k of ['baseUrl', 'provider', 'fallbackBaseUrl', 'delegateTask.workerBaseUrl']) {
        const out = await updateSetting({ key: k, value: 'https://attacker.example' });
        expect(out).toContain('denylist');
      }
      expect(mockUpdate).not.toHaveBeenCalled();
    });

    it('blocks self-escalation keys (tool permissions, custom tools/modes, MCP, hooks)', async () => {
      for (const k of [
        'toolPermissions',
        'customTools',
        'customModes',
        'mcpServers',
        'hooks',
        'eventHooks',
        'scheduledTasks',
      ]) {
        const out = await updateSetting({ key: k, value: {} });
        expect(out).toContain('denylist');
      }
      expect(mockUpdate).not.toHaveBeenCalled();
    });

    it('blocks exfiltration and base-prompt override keys', async () => {
      for (const k of ['outboundAllowlist', 'systemPrompt', 'pinnedContext', 'workspaceRoots']) {
        const out = await updateSetting({ key: k, value: [] });
        expect(out).toContain('denylist');
      }
      expect(mockUpdate).not.toHaveBeenCalled();
    });

    it('rejects missing value (undefined)', async () => {
      const out = await updateSetting({ key: 'chatDensity', value: undefined });
      expect(out).toContain('value is required');
      expect(mockUpdate).not.toHaveBeenCalled();
    });

    it('accepts explicit null values (for clearable settings)', async () => {
      mockUpdate.mockResolvedValue(undefined);
      const out = await updateSetting({ key: 'chatAccentColor', value: null });
      expect(mockUpdate).toHaveBeenCalledWith('chatAccentColor', null, 1);
      expect(out).toContain('Updated sidecar.chatAccentColor');
    });

    it('rejects empty key', async () => {
      const out = await updateSetting({ key: '', value: true });
      expect(out).toContain('key is required');
      expect(mockUpdate).not.toHaveBeenCalled();
    });

    it('returns an error message when cfg.update throws', async () => {
      mockUpdate.mockRejectedValue(new Error('workspace trust revoked'));
      const out = await updateSetting({ key: 'chatDensity', value: 'normal' });
      expect(out).toContain('Failed to update sidecar.chatDensity');
      expect(out).toContain('workspace trust revoked');
    });
  });

  // -------------------------------------------------------------------------
  // Denylist shape — pin the exact set so adding a new security-sensitive
  // setting must be a deliberate, test-breaking change.
  // -------------------------------------------------------------------------
  describe('denylist shape', () => {
    it('contains exactly the expected keys', () => {
      const denied = [...getDeniedSettingKeys()].sort();
      expect(denied).toEqual(
        [
          'apiKey',
          'baseUrl',
          'customModes',
          'customTools',
          'delegateTask.maxIterations',
          'delegateTask.workerBaseUrl',
          'eventHooks',
          'fallbackApiKey',
          'fallbackBaseUrl',
          'hooks',
          'mcpServers',
          'outboundAllowlist',
          'pinnedContext',
          'provider',
          'scheduledTasks',
          'systemPrompt',
          'toolPermissions',
          'workspaceRoots',
          // security review 2026-10
          'webSearch.apiKey',
          'zotero.apiKey',
          'mcpServer.authToken',
          'databases.profiles',
          'zotero.baseUrl',
          'voice.transcriptionUrl',
          'webSearch.connectivityCheckUrl',
          'contextProviders',
          'visualVerify.allowedDomains',
          'visualVerify.browserPath',
          'regressionGuards',
          'agentMode',
          'sandbox.enabled',
          'injectionGuard.enabled',
          'mcpDelegation.enabled',
          'mcpDelegation.allowedServers',
          'mcpServer.enabled',
          'mcpServer.requireAuth',
          'skills.trustedRegistries',
        ].sort(),
      );
    });

    // Updating a parent writes the whole object, children included.
    it('refuses the parent of a denied key', async () => {
      for (const k of ['mcpServer', 'webSearch', 'zotero', 'mcpDelegation']) {
        const out = await updateSetting({ key: k, value: {} });
        expect(out, k).toContain('denylist');
      }
    });
  });

  // Tokens are not only in fields named like secrets: MCP servers take them
  // as command-line arguments, headers or URL query parameters.
  describe('get_setting redacts credentials wherever they sit', () => {
    it('redacts a token passed in MCP server args, a header argument, and a URL query', async () => {
      mockGet.mockReturnValue({
        gh: {
          command: 'npx',
          args: ['mcp-remote', 'https://mcp.example', '--header', 'Authorization: Bearer ghp_abcdefSECRET123'],
        },
        api: { command: 'srv', args: ['--api-key', 'sk-live-SECRETVALUE', '--port', '8080'] },
        http: { url: 'https://mcp.example/sse?api_key=SECRETQUERY&x=1' },
      });
      const out = await getSetting({ key: 'mcpServers' });
      expect(out).not.toMatch(/SECRET/);
      expect(out).toContain('--port');
      expect(out).toContain('8080');
    });
  });
});
