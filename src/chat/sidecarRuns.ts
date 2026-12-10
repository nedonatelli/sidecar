import * as vscode from 'vscode';
import * as path from 'path';
import { runAgentLoop, type AgentCallbacks } from '../agent/loop.js';
import { getWorkspaceRoot } from '../config/workspace.js';
import type { SideCarClient } from '../ollama/client.js';
import type { ChatMessage } from '../ollama/types.js';
import type { MCPManager } from '../agent/mcpManager.js';
import { getConfig, resolveMode, type SideCarConfig } from '../config/settings.js';
import type { ApprovalMode, ConfirmFn } from '../agent/executor.js';

/**
 * Runs SideCar starts from VS Code's chat: the `sidecar_delegate` tool
 * (delegateTool.ts) and the `sidecar_*` language model tools (lmTools.ts).
 * These used to live with the `@sidecar` chat participant, removed in #538.
 */

/**
 * How a run started from VS Code's chat asks before acting. It runs SideCar's
 * own agent loop or tools, so VS Code's chat tool-approval UI never sees the
 * calls inside it. It follows `sidecar.agentMode` like the SideCar panel does,
 * asking through a modal (a chat tool cannot wait on a click in the panel).
 * Two modes need the panel's own UI -- `plan` (the plan view) and `review`
 * (the pending-edit queue; without one, writes would land unprompted) -- so
 * they run as `cautious` here.
 */
export function chatApprovalOptions(config: Pick<SideCarConfig, 'agentMode' | 'customModes'>): {
  approvalMode: ApprovalMode;
  modeToolPermissions: Record<string, 'allow' | 'deny' | 'ask'>;
  confirmFn: ConfirmFn;
} {
  const resolved = resolveMode(config.agentMode, config.customModes);
  const approvalMode: ApprovalMode =
    resolved.approvalBehavior === 'plan' || resolved.approvalBehavior === 'review'
      ? 'cautious'
      : resolved.approvalBehavior;
  return {
    approvalMode,
    modeToolPermissions: resolved.toolPermissions,
    // Only bold markers are stripped: the message and the detail carry the
    // command and paths being approved, which must be shown exactly.
    confirmFn: async (message, actions, options) => {
      const plain = message.replace(/\*\*/g, '').trim();
      return vscode.window.showWarningMessage(
        `SideCar: ${plain}`,
        { modal: true, detail: options?.detail },
        ...actions,
      );
    },
  };
}

// ---------------------------------------------------------------------------
// Modes other than agent: one completion under a focused prompt
// ---------------------------------------------------------------------------

export interface SlashCommandDef {
  readonly systemPrompt: string;
  readonly preamble: (prompt: string) => string;
}

export const GENERIC_SYSTEM_PROMPT =
  'You are SideCar, an expert AI coding assistant. ' +
  'Give concise, accurate answers. Format code in fenced code blocks with the language identifier.';

export const SLASH_COMMANDS: Record<string, SlashCommandDef> = {
  review: {
    systemPrompt:
      'You are SideCar, an expert code reviewer. ' +
      'Review the provided code for bugs, security issues, performance problems, and style. ' +
      'Be specific: cite line numbers or symbol names when relevant. ' +
      'Format findings as a short bulleted list followed by any suggested rewrite.',
    preamble: (p) => (p.trim() ? `Review the following:\n\n${p}` : 'Review the attached code.'),
  },
  fix: {
    systemPrompt:
      'You are SideCar, an expert debugging assistant. ' +
      'Identify the root cause of the issue and provide a corrected version of the code. ' +
      'Output only the fixed code block followed by a one-sentence explanation.',
    preamble: (p) => (p.trim() ? `Fix the following:\n\n${p}` : 'Fix the attached code.'),
  },
  explain: {
    systemPrompt:
      'You are SideCar, an expert code explainer. ' +
      'Explain what the code does clearly and concisely. ' +
      'Cover: purpose, key logic, inputs/outputs, and any non-obvious behaviour.',
    preamble: (p) => (p.trim() ? `Explain the following:\n\n${p}` : 'Explain the attached code.'),
  },
  'commit-message': {
    systemPrompt:
      'You are SideCar, a git commit-message writer. ' +
      'Output a single conventional-commits message (type(scope): subject, ≤72 chars). ' +
      'Optionally add a short body paragraph if the change warrants it. ' +
      'Do not wrap in code fences.',
    preamble: (p) =>
      p.trim()
        ? `Write a commit message for the following diff or description:\n\n${p}`
        : 'Write a commit message for the attached diff.',
  },
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Adapt a VS Code CancellationToken to an AbortSignal. */
export function tokenToSignal(token: vscode.CancellationToken): AbortSignal {
  const ac = new AbortController();
  if (token.isCancellationRequested) {
    ac.abort();
  } else {
    token.onCancellationRequested(() => ac.abort());
  }
  return ac.signal;
}

/** Read a VS Code Uri into text, capped at maxBytes. */
export async function readUri(uri: vscode.Uri, maxBytes = 512_000): Promise<string> {
  try {
    const doc = await vscode.workspace.openTextDocument(uri);
    const text = doc.getText();
    return text.length > maxBytes ? text.slice(0, maxBytes) + '\n[...truncated]' : text;
  } catch {
    return '';
  }
}

// ---------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------

/**
 * A mode other than agent: one plain completion under its own system prompt. The
 * prompt is passed per call, not set on the client -- the client is the
 * SideCar panel's, and setting it replaced the panel's prompt.
 */
export async function streamSlashCompletion(
  client: SideCarClient,
  messages: ChatMessage[],
  systemPrompt: string,
  signal: AbortSignal,
  onText: (text: string) => void,
): Promise<void> {
  for await (const event of client.streamChat(messages, signal, undefined, systemPrompt)) {
    if (signal.aborted) break;
    if (event.type === 'text') {
      onText(event.text);
    } else if (event.type === 'stop') {
      break;
    }
  }
}

/** Where an agent run reports what it is doing. */
export interface AgentRunSink {
  onText: (text: string) => void;
  onProgress: (message: string) => void;
  onToolError: () => void;
  /** Streamed tool output; omitted, it is dropped. */
  onToolOutput?: (chunk: string) => void;
}

/**
 * A request through SideCar's own agent loop under the user's approval mode
 * (`chatApprovalOptions`). Returns the absolute paths of the files the
 * run wrote or edited.
 */
export async function runSidecarAgent(
  client: SideCarClient,
  messages: ChatMessage[],
  systemPrompt: string,
  signal: AbortSignal,
  sink: AgentRunSink,
  mcpManager?: MCPManager,
): Promise<Set<string>> {
  const editedFiles = new Set<string>();
  const workspaceRoot = getWorkspaceRoot();

  const callbacks: AgentCallbacks = {
    onText: sink.onText,
    onThinking: () => {}, // suppress raw thinking blocks in chat
    // Capture file paths from write/edit tool calls.
    onToolCall: (name, input) => {
      if ((name === 'write_file' || name === 'edit_file' || name === 'create_file') && typeof input.path === 'string') {
        editedFiles.add(path.isAbsolute(input.path) ? input.path : path.join(workspaceRoot, input.path));
      }
      sink.onProgress(`Running \`${name}\`…`);
    },
    onToolResult: (_name, _result, isError) => {
      if (isError) sink.onToolError();
    },
    onToolOutput: (_name, chunk) => sink.onToolOutput?.(chunk),
    onProgressSummary: sink.onProgress,
    onDone: () => {},
  };

  await runAgentLoop(client, messages, callbacks, signal, {
    ...chatApprovalOptions(getConfig()),
    systemPromptOverride: systemPrompt,
    mcpManager,
  });
  return editedFiles;
}
