import { describe, it, expect } from 'vitest';
import {
  buildUiSettingsMessage,
  buildAgentModeMessage,
  buildActiveFileMessage,
  buildThinkingStateMessage,
  UI_CONFIG_KEYS,
  THINKING_CONFIG_KEYS,
} from './chatViewLifecycle.js';

describe('buildUiSettingsMessage', () => {
  it('returns a uiSettings command with all fields', () => {
    const msg = buildUiSettingsMessage({
      chatDensity: 'compact',
      chatFontSize: 14,
      chatAccentColor: '#ff0000',
      voiceEnabled: false,
    });
    expect(msg.command).toBe('uiSettings');
    expect(msg.chatDensity).toBe('compact');
    expect(msg.chatFontSize).toBe(14);
    expect(msg.chatAccentColor).toBe('#ff0000');
  });

  it('accepts all three density values', () => {
    for (const density of ['compact', 'normal', 'comfortable'] as const) {
      const msg = buildUiSettingsMessage({
        chatDensity: density,
        chatFontSize: 13,
        chatAccentColor: '',
        voiceEnabled: false,
      });
      expect(msg.chatDensity).toBe(density);
    }
  });
});

describe('buildAgentModeMessage', () => {
  it('returns a setAgentMode command with mode and customModes', () => {
    const msg = buildAgentModeMessage({
      agentMode: 'autonomous',
      customModes: [{ name: 'My Mode', description: 'does stuff' }],
    });
    expect(msg.command).toBe('setAgentMode');
    expect(msg.agentMode).toBe('autonomous');
    expect(msg.customModes).toEqual([{ name: 'My Mode', description: 'does stuff' }]);
  });

  it('handles empty customModes array', () => {
    const msg = buildAgentModeMessage({ agentMode: 'cautious', customModes: [] });
    expect(msg.customModes).toHaveLength(0);
  });
});

describe('buildActiveFileMessage', () => {
  it('returns fileName as basename and full filePath for an absolute path', () => {
    const msg = buildActiveFileMessage('/home/user/project/src/foo.ts');
    expect(msg.command).toBe('activeFileChanged');
    expect(msg.fileName).toBe('foo.ts');
    expect(msg.filePath).toBe('/home/user/project/src/foo.ts');
  });

  it('returns undefined fileName when filePath is undefined', () => {
    const msg = buildActiveFileMessage(undefined);
    expect(msg.command).toBe('activeFileChanged');
    expect(msg.fileName).toBeUndefined();
    expect(msg.filePath).toBeUndefined();
  });

  it('handles a filename with no directory', () => {
    const msg = buildActiveFileMessage('index.js');
    expect(msg.fileName).toBe('index.js');
  });
});

describe('UI_CONFIG_KEYS', () => {
  it('contains the three UI-relevant config keys', () => {
    expect(UI_CONFIG_KEYS).toContain('sidecar.chatDensity');
    expect(UI_CONFIG_KEYS).toContain('sidecar.chatFontSize');
    expect(UI_CONFIG_KEYS).toContain('sidecar.chatAccentColor');
  });

  it('has exactly four entries', () => {
    expect(UI_CONFIG_KEYS).toHaveLength(4);
  });
});

describe('buildThinkingStateMessage (header Thinking picker, #655)', () => {
  const msg = (baseUrl: string, provider: string, values: (string | boolean)[] | null = null) =>
    buildThinkingStateMessage(
      { baseUrl, provider, ollamaDisableThinking: false, thinkingEffort: 'default' } as never,
      values,
    );

  it('is shown on every backend that takes a level, and hidden on the ones that do not', () => {
    expect(msg('http://localhost:11434', 'auto').thinkingSupported).toBe(true);
    expect(msg('http://gpu-box:8080', 'ollama').thinkingSupported).toBe(true);
    expect(msg('https://api.anthropic.com', 'auto').thinkingSupported).toBe(true);
    expect(msg('http://localhost:11434', 'openai').thinkingSupported).toBe(true);
    expect(msg('x', 'bedrock').thinkingSupported).toBe(true);
    expect(msg('x', 'gemini').thinkingSupported).toBe(true);
    expect(msg('x', 'copilot').thinkingSupported).toBe(false);
    expect(msg('x', 'kickstand').thinkingSupported).toBe(false);
  });

  it("offers an Ollama model's own levels", () => {
    expect(msg('http://localhost:11434', 'auto', [false, true]).thinkingLevels).toEqual(['default', 'off']);
    expect(msg('http://localhost:11434', 'auto', ['low', 'medium', 'high', 'xhigh']).thinkingLevels).toEqual([
      'default',
      'low',
      'medium',
      'high',
      'xhigh',
    ]);
  });

  it('offers effort levels on Anthropic and reasoning levels on OpenAI-compatible servers', () => {
    expect(msg('https://api.anthropic.com', 'auto').thinkingLevels).toEqual([
      'default',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);
    expect(msg('x', 'openai').thinkingLevels).toEqual([
      'default',
      'off',
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);
  });

  it('shows the level in force, reading the older setting as off', () => {
    const base = { baseUrl: 'http://localhost:11434', provider: 'auto' } as const;
    expect(buildThinkingStateMessage({ ...base, ollamaDisableThinking: false, thinkingEffort: 'default' })).toEqual({
      command: 'thinkingState',
      thinkingSupported: true,
      thinkingLevels: ['default', 'off'],
      thinkingLevel: 'default',
      thinkingEnabled: true,
    });
    const off = buildThinkingStateMessage({ ...base, ollamaDisableThinking: true, thinkingEffort: 'default' });
    expect(off.thinkingLevel).toBe('off');
    expect(off.thinkingEnabled).toBe(false);
  });

  it('keeps a set level the list lacks, so the picker shows what is set', () => {
    const m = buildThinkingStateMessage(
      { baseUrl: 'http://localhost:11434', provider: 'auto', ollamaDisableThinking: false, thinkingEffort: 'max' },
      [false, true],
    );
    expect(m.thinkingLevels).toEqual(['default', 'off', 'max']);
    expect(m.thinkingLevel).toBe('max');
  });

  it('re-syncs on either setting, a model switch and a backend switch', () => {
    expect(THINKING_CONFIG_KEYS).toEqual([
      'sidecar.thinking.effort',
      'sidecar.ollama.disableThinking',
      'sidecar.model',
      'sidecar.baseUrl',
      'sidecar.provider',
    ]);
  });
});
