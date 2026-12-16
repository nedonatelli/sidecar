import { describe, it, expect, vi } from 'vitest';
import { languages, workspace, type Uri } from 'vscode';
import { executeTool } from './executor.js';

// #560: the post-write security scan read the MAIN tree's copy of the file, so
// in a shadow run (context.cwd) the model never saw a warning about the secret
// it had just written, and diagnostics pointed at the main file.

vi.mock('../config/settings.js', () => ({
  getConfig: vi.fn(() => ({ toolPermissions: {}, hooks: {} })),
}));
vi.mock('./tools.js', () => ({ findTool: vi.fn() }));

import { findTool } from './tools.js';

describe('post-write security scan in a shadow run (#560)', () => {
  it('scans what was written and reports it at the shadow path', async () => {
    const shown = new Map<string, { source?: string }[]>();
    vi.spyOn(languages, 'createDiagnosticCollection').mockReturnValue({
      set: (uri: Uri, d: never[]) => shown.set(uri.fsPath, d),
      delete: (uri: Uri) => shown.delete(uri.fsPath),
      clear: () => shown.clear(),
      dispose: () => {},
    } as never);
    // The main tree's copy is clean; only the shadow has the key.
    const readFile = vi.spyOn(workspace.fs, 'readFile').mockResolvedValue(Buffer.from('X = 1\n') as never);
    vi.mocked(findTool).mockReturnValue({
      definition: { name: 'write_file', description: '', input_schema: { type: 'object', properties: {} } },
      requiresApproval: false,
      executor: async () => 'File written: config.py',
    } as never);

    const result = await executeTool(
      {
        type: 'tool_use',
        id: 'w1',
        name: 'write_file',
        input: { path: 'config.py', content: 'AWS_SECRET_ACCESS_KEY = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"\n' },
      },
      { approvalMode: 'autonomous', executorContext: { cwd: '/shadow/task-1' } as never },
    );

    expect(result.content).toContain('Security scan');
    expect(readFile).not.toHaveBeenCalled();
    const paths = [...shown.keys()].map((p) => p.split('\\').join('/'));
    expect(paths.some((p) => p.endsWith('/shadow/task-1/config.py'))).toBe(true);
  });
});
