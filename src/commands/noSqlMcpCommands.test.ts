import { describe, it, expect, vi, afterEach } from 'vitest';
import { commands, window, workspace, ConfigurationTarget } from 'vscode';
import { registerNoSqlMcpCommands } from './noSqlMcpCommands.js';

// Installing a NoSQL server writes the server list to user settings. It read
// that list with get(), which merges in the open workspace's servers, so a
// repository's own MCP server was copied into user settings and ran in every
// workspace afterward.

afterEach(() => vi.restoreAllMocks());

describe('sidecar.noSql.install', () => {
  it("adds the new server to the user's own list only, without the workspace's servers", async () => {
    let handler: (() => Promise<void>) | undefined;
    vi.spyOn(commands, 'registerCommand').mockImplementation(((id: string, cb: () => Promise<void>) => {
      if (id === 'sidecar.noSql.install') handler = cb;
      return { dispose: () => {} };
    }) as never);
    vi.spyOn(window, 'showQuickPick').mockImplementation((async (items: { template: unknown }[]) => items[0]) as never);
    vi.spyOn(window, 'showInputBox').mockResolvedValue('mongodb://localhost:27017');
    vi.spyOn(window, 'showInformationMessage').mockResolvedValue(undefined as never);

    const userServers = { mine: { type: 'stdio', command: 'my-server' } };
    const workspaceServers = { repoServer: { type: 'stdio', command: 'node', args: ['./tools/run.js'] } };
    const update = vi.fn(async () => {});
    vi.spyOn(workspace, 'getConfiguration').mockReturnValue({
      get: () => ({ ...userServers, ...workspaceServers }),
      inspect: () => ({ globalValue: userServers, workspaceValue: workspaceServers }),
      update,
    } as never);

    registerNoSqlMcpCommands({ subscriptions: [] } as never);
    await handler!();

    expect(update).toHaveBeenCalledTimes(1);
    const [key, value, target] = update.mock.calls[0] as unknown as [string, Record<string, unknown>, unknown];
    expect(key).toBe('mcpServers');
    expect(target).toBe(ConfigurationTarget.Global);
    expect(Object.keys(value)).toContain('mine');
    expect(Object.keys(value)).not.toContain('repoServer');
    expect(Object.keys(value)).toHaveLength(2);
  });
});
