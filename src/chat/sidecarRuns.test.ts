import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as vscode from 'vscode';

vi.mock('../agent/loop.js', () => ({ runAgentLoop: vi.fn(async () => undefined) }));
const config = vi.hoisted(() => ({ agentMode: 'cautious', customModes: [] as unknown[] }));
vi.mock('../config/settings.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, getConfig: () => config };
});

import { runAgentLoop } from '../agent/loop.js';
import { chatApprovalOptions, runSidecarAgent } from './sidecarRuns.js';

// Runs started from VS Code's chat (sidecar_delegate, the sidecar_* tools) use
// SideCar's own loop, so VS Code's chat tool approval never sees the calls
// inside them. The @sidecar participant they came from once ran every request
// as 'autonomous' -- a user in cautious mode got no prompt before writes.

describe('chatApprovalOptions', () => {
  it.each([
    ['cautious', 'cautious'],
    ['manual', 'manual'],
    ['autonomous', 'autonomous'],
    ['plan', 'cautious'], // needs the SideCar panel's plan view
    ['review', 'cautious'], // needs the panel's pending-edit queue
  ])('agentMode %s runs as %s', (mode, expected) => {
    expect(chatApprovalOptions({ agentMode: mode, customModes: [] }).approvalMode).toBe(expected);
  });

  it('asks through a modal and returns the chosen action', async () => {
    const warn = vi.spyOn(vscode.window, 'showWarningMessage').mockResolvedValue('Allow' as never);
    const { confirmFn } = chatApprovalOptions({ agentMode: 'cautious', customModes: [] });
    expect(await confirmFn('Run **`rm -rf build`**?', ['Allow', 'Deny'])).toBe('Allow');
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('rm -rf build'),
      { modal: true, detail: undefined },
      'Allow',
      'Deny',
    );
  });

  it('shows the command it is approving: the detail is kept and paths are not altered', async () => {
    const warn = vi.spyOn(vscode.window, 'showWarningMessage').mockResolvedValue('Deny' as never);
    const { confirmFn } = chatApprovalOptions({ agentMode: 'cautious', customModes: [] });
    await confirmFn('Allow SideCar to run run_command?', ['Allow', 'Deny'], {
      modal: true,
      detail: 'command: git push --force origin main',
    });
    expect(warn.mock.calls.at(-1)?.[1]).toEqual({ modal: true, detail: 'command: git push --force origin main' });
    await confirmFn('SideCar wants to use **write_file**:\npath: src/__init__.py > out', ['Allow', 'Deny']);
    expect(String(warn.mock.calls.at(-1)?.[0])).toContain('src/__init__.py > out');
  });
});

describe('runSidecarAgent', () => {
  beforeEach(() => vi.mocked(runAgentLoop).mockClear());

  it("runs under the user's approval mode with a working confirm, not 'autonomous'", async () => {
    config.agentMode = 'cautious';
    await runSidecarAgent(
      {} as never,
      [{ role: 'user', content: 'delete the build folder' }],
      'system',
      new AbortController().signal,
      { onText() {}, onProgress() {}, onToolError() {} },
    );

    const options = vi.mocked(runAgentLoop).mock.calls[0][4] as Record<string, unknown>;
    expect(options.approvalMode).toBe('cautious');
    expect(typeof options.confirmFn).toBe('function');
  });
});
