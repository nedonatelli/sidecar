import type { ToolDefinition } from '../../ollama/types.js';
import type { RegisteredTool, ToolExecutorContext } from './shared.js';
import { getConfig } from '../../config/settings.js';
import { redactSecrets } from '../securityScanner.js';
import type { MCPManager } from '../mcpManager.js';

// Tool names that signal a server accepts a high-level task description
// rather than structured function parameters. Checked in order — first
// match wins. Servers that don't follow this convention can be targeted
// explicitly via the `tool` parameter.
const TASK_TOOL_CANDIDATES = ['run_task', 'execute_task', 'task', 'run', 'execute', 'process', 'handle'];

const MCP_DELEGATE_TIMEOUT_MS = 60_000;

/**
 * Resolve the tool name to call on a given MCP server.
 * Returns null if no suitable task tool is found.
 */
export function resolveTaskTool(
  serverName: string,
  toolNames: string[],
  explicitTool?: string,
): { toolName: string } | { error: string } {
  if (explicitTool) {
    if (!toolNames.includes(explicitTool)) {
      return {
        error:
          `Tool "${explicitTool}" not found on server "${serverName}". ` +
          `Available: ${toolNames.join(', ') || '(none)'}`,
      };
    }
    return { toolName: explicitTool };
  }

  for (const candidate of TASK_TOOL_CANDIDATES) {
    if (toolNames.includes(candidate)) return { toolName: candidate };
  }

  return {
    error:
      `No task-entry-point tool found on server "${serverName}". ` +
      `Available tools: ${toolNames.join(', ') || '(none)'}. ` +
      `Use the \`tool\` parameter to specify which tool to call.`,
  };
}

/**
 * The MCP tool a delegate_to_mcp call would reach, as `mcp_<server>_<tool>`,
 * so the executor can apply that tool's own permissions to the call. Null when
 * the call names no connected server or no tool resolves.
 */
export function delegatedMcpToolName(
  input: Record<string, unknown>,
  mcpManager: Pick<MCPManager, 'isServerConnected' | 'getServerToolNames' | 'qualifiedToolName'> | undefined,
): string | null {
  const server = typeof input.server === 'string' ? input.server.trim() : '';
  if (!server || !mcpManager?.isServerConnected(server)) return null;
  const explicitTool = typeof input.tool === 'string' ? input.tool.trim() || undefined : undefined;
  const resolved = resolveTaskTool(server, mcpManager.getServerToolNames(server), explicitTool);
  return 'error' in resolved ? null : catalogName(mcpManager, server, resolved.toolName);
}

/**
 * The name the catalog, and so the user's `toolPermissions`, knows this tool
 * by. `mcp_<server>_<tool>` built from the raw names differs from it whenever
 * a name holds a character outside `[A-Za-z0-9_-]`, is long enough to be
 * truncated, or collided with another server's tool.
 */
function catalogName(mcpManager: Pick<MCPManager, 'qualifiedToolName'>, server: string, tool: string): string {
  return mcpManager.qualifiedToolName(server, tool) ?? `mcp_${server}_${tool}`;
}

export async function delegateToMcp(input: Record<string, unknown>, context?: ToolExecutorContext): Promise<string> {
  const cfg = context?.config ?? getConfig();
  if (!cfg.mcpDelegationEnabled) {
    return 'MCP task delegation is disabled. Enable it with `sidecar.mcpDelegation.enabled = true`.';
  }

  const server = (input.server as string | undefined)?.trim();
  const task = (input.task as string | undefined)?.trim();
  const explicitTool = (input.tool as string | undefined)?.trim() || undefined;
  const taskContext = (input.context as string | undefined)?.trim() || undefined;

  if (!server) return 'Missing required parameter: server';
  if (!task) return 'Missing required parameter: task';

  // Allowlist check
  if (cfg.mcpDelegationAllowedServers.length > 0 && !cfg.mcpDelegationAllowedServers.includes(server)) {
    return (
      `Server "${server}" is not in the delegation allowlist. ` +
      `Allowed servers: ${cfg.mcpDelegationAllowedServers.join(', ')}`
    );
  }

  const mcpManager = context?.mcpManager;
  if (!mcpManager) {
    return 'MCP manager not available — delegate_to_mcp requires an active agent context.';
  }

  if (!mcpManager.isServerConnected(server)) {
    const known = mcpManager.getServerNames();
    return `Server "${server}" is not connected. ` + `Connected servers: ${known.join(', ') || '(none)'}`;
  }

  const toolNames = mcpManager.getServerToolNames(server);
  const resolved = resolveTaskTool(server, toolNames, explicitTool);
  if ('error' in resolved) return resolved.error;

  // A deny the user set on the target MCP tool must hold when it is reached
  // this way too; the executor only ever sees the name `delegate_to_mcp`.
  const qualified = catalogName(mcpManager, server, resolved.toolName);
  if (cfg.toolPermissions?.[qualified] === 'deny') {
    throw new Error(`Tool "${qualified}" is denied by sidecar.toolPermissions.`);
  }

  // Redact secrets before the payload leaves for a third-party MCP server.
  // task/context are free-text fields the model may have populated with
  // content it read (file bodies, command output), so scrub them per the
  // guarantee documented in SECURITY.md.
  const toolInput: Record<string, unknown> = { task: redactSecrets(task) };
  if (taskContext) toolInput.context = redactSecrets(taskContext);

  try {
    let timeoutHandle: ReturnType<typeof setTimeout>;
    const racePromise = new Promise<never>((_, reject) => {
      timeoutHandle = setTimeout(
        () => reject(new Error(`MCP delegation timed out after ${MCP_DELEGATE_TIMEOUT_MS / 1000}s`)),
        MCP_DELEGATE_TIMEOUT_MS,
      );
      context?.signal?.addEventListener('abort', () => reject(new Error('MCP delegation aborted')), { once: true });
    });
    try {
      return await Promise.race([mcpManager.callServerTool(server, resolved.toolName, toolInput), racePromise]);
    } finally {
      clearTimeout(timeoutHandle!);
    }
  } catch (err) {
    // A failed delegation must surface as is_error=true: the MCP verify
    // discipline treats a delegation as an unverified MUTATION, so a failure
    // reported as success would let the completion gate believe work landed.
    throw new Error(
      `Delegation to "${server}/${resolved.toolName}" failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export const mcpDelegateDef: ToolDefinition = {
  name: 'delegate_to_mcp',
  nondeterministicOutput: true,
  description:
    'Delegate a sub-task to a configured MCP server that has its own agent or reasoning loop. ' +
    'The server receives the task description, runs it autonomously, and returns structured results. ' +
    'Use this to offload specialised work (e.g. symbolic math, live web search, sandboxed code execution) ' +
    'to a server that is better suited for it than the current model. ' +
    'Specify `server` (the key from sidecar.mcpServers config), `task` (natural language), ' +
    'and optionally `tool` (the server tool to invoke — auto-detected if omitted) ' +
    'and `context` (extra context to pass alongside the task). ' +
    'Example: `delegate_to_mcp(server="math-engine", task="integrate x^2 from 0 to 3")`.',
  input_schema: {
    type: 'object',
    properties: {
      server: {
        type: 'string',
        description: 'MCP server name as configured in sidecar.mcpServers (e.g. "math-engine")',
      },
      task: {
        type: 'string',
        description: 'Natural language description of the sub-task for the server to complete',
      },
      tool: {
        type: 'string',
        description: 'Specific tool to call on the server. Auto-detected (run_task, execute, etc.) when omitted.',
      },
      context: {
        type: 'string',
        description: 'Additional context from the current conversation to include with the task',
      },
    },
    required: ['server', 'task'],
  },
};

export const mcpDelegateTools: RegisteredTool[] = [
  {
    definition: mcpDelegateDef,
    executor: delegateToMcp,
    // It calls ANY tool on a connected server, including agentic ones that act
    // on the user's behalf -- the same approval every MCP tool has.
    requiresApproval: true,
  },
];
