import { describe, it, expect, vi, afterEach } from 'vitest';
import { runAgentLoop } from './loop.js';
import { getConfig } from '../config/settings.js';
import type { ChatMessage, StreamEvent } from '../ollama/types.js';
import type { SideCarClient } from '../ollama/client.js';
import type { AgentCallbacks } from './loop.js';

const { probeDef } = vi.hoisted(() => ({
  probeDef: {
    name: 'probe',
    description: 'look at something',
    input_schema: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] },
  },
}));

vi.mock('./tools.js', () => ({
  getToolDefinitions: () => [probeDef],
  getToolDefinitionsForTier: () => [probeDef],
  getDiagnostics: async () => 'No diagnostics',
}));

// #631: with the setting on, the turn's tool results carry a run-status note
// when the turns left cross a threshold; with it off (the default), nothing.

afterEach(() => {
  delete process.env.SIDECAR_DISABLE_CYCLE_DETECTION;
});

/** A model that calls `probe` every turn; returns every tool result it was shown. */
async function probeEveryTurn(runStatusNotesEnabled: boolean) {
  process.env.SIDECAR_DISABLE_CYCLE_DETECTION = 'true';
  let turn = 0;
  const shown = new Map<string, string>();
  const client = {
    async *streamChat(messages: ChatMessage[]): AsyncGenerator<StreamEvent> {
      turn++;
      for (const m of messages) {
        if (typeof m.content === 'string') continue;
        for (const b of m.content) if (b.type === 'tool_result') shown.set(b.tool_use_id, b.content);
      }
      const toolUse = { type: 'tool_use', id: `c${turn}`, name: 'probe', input: { n: turn } };
      yield { type: 'tool_use', toolUse } as StreamEvent;
      yield { type: 'stop', stopReason: 'tool_use' };
    },
    getSystemPrompt: () => '',
    getRouter: () => null,
    getModel: () => 'mock-model',
  } as unknown as SideCarClient;
  const probe = { definition: probeDef, requiresApproval: false, executor: async () => 'nothing here' };
  const callbacks: AgentCallbacks = {
    onText: () => {},
    onToolCall: () => {},
    onToolResult: () => {},
    onDone: () => {},
  };
  await runAgentLoop(client, [{ role: 'user', content: 'fix the bug' }], callbacks, new AbortController().signal, {
    extraTools: [probe] as never,
    approvalMode: 'autonomous',
    maxIterations: 12,
    config: {
      ...getConfig(),
      completionGateEnabled: false,
      adaptiveScaffoldingEnabled: false,
      runStatusNotesEnabled,
    },
  });
  return shown;
}

describe('run-status notes in the loop (#631)', () => {
  it('appends one note to the tool result of the turn that leaves 10 iterations', async () => {
    const shown = await probeEveryTurn(true);
    const noted = [...shown].filter(([, c]) => c.includes('[Run status:'));
    expect(noted).toHaveLength(1);
    expect(noted[0][0]).toBe('c2');
    expect(noted[0][1]).toContain('iteration 2 of 12, 10 left');
    // After the fenced tool output, not inside it, so it is not read as tool data.
    expect(noted[0][1]).toMatch(/nothing here\n<\/tool_output>\n\n\[Run status:/);
  });

  it('adds nothing when the setting is off', async () => {
    const shown = await probeEveryTurn(false);
    expect(shown.size).toBeGreaterThan(2);
    expect([...shown.values()].some((c) => c.includes('[Run status:'))).toBe(false);
  });
});
