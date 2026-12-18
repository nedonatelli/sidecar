import { describe, it, expect } from 'vitest';
import { workspace } from 'vscode';
import { getSetting, updateSetting } from '../../src/agent/tools/settings.js';
import { mountWorkspaceRoot } from './workspaceSandbox.js';

describe('settings in the eval sandbox', () => {
  it('a changed setting reads back for that run and is gone after it', async () => {
    const restore = mountWorkspaceRoot(process.cwd());
    try {
      await updateSetting({ key: 'ollama.numCtx', value: 65536 });
      expect(await getSetting({ key: 'ollama.numCtx' })).toBe('sidecar.ollama.numCtx = 65536');
    } finally {
      restore();
    }
    expect(workspace.getConfiguration('sidecar').get('ollama.numCtx')).toBeUndefined();
  });
});
