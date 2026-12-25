import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { handleResume, handleCompactContext, handleGenerateDoc, handleGenerateTests } from './agentHandlers.js';
import {
  handleMcpStatus,
  handleListMemories,
  handleSearchMemories,
  handleGetSkillsForMenu,
  handleToggleVerbose,
  handleSetThinkingLevel,
} from './infoHandlers.js';
import { window, workspace, ConfigurationTarget } from 'vscode';
import { invalidateConfigCache } from '../../config/settings.js';

// Mock dependent modules so agentHandlers can call them without real LLM/filesystem
const { mockGenerateDocumentation } = vi.hoisted(() => ({
  mockGenerateDocumentation: vi.fn().mockResolvedValue('/** Documented code */\nfunction foo() {}'),
}));
vi.mock('../../agent/docGenerator.js', () => ({
  generateDocumentation: mockGenerateDocumentation,
}));
const { mockGenerateTests } = vi.hoisted(() => ({
  mockGenerateTests: vi.fn().mockResolvedValue({ testFileName: 'app.test.ts', content: 'test("works", () => {})' }),
}));
vi.mock('../../agent/testGenerator.js', () => ({
  generateTests: mockGenerateTests,
}));
vi.mock('../../agent/scaffold.js', () => ({
  generateScaffold: vi.fn().mockResolvedValue('export class MyComponent {}'),
  getTemplateList: vi.fn().mockReturnValue('Available templates: component, service, hook'),
}));
vi.mock('../../agent/lintFix.js', () => ({
  runLint: vi.fn().mockResolvedValue({ output: 'All clear', success: true }),
}));
vi.mock('../../agent/depAnalysis.js', () => ({
  analyzeDependencies: vi.fn().mockResolvedValue('# Dependencies\nNo issues found.'),
}));
vi.mock('../../agent/specDriven.js', () => ({
  generateSpec: vi.fn().mockResolvedValue('## Spec\n- A'),
  saveSpec: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../../agent/batch.js', () => ({
  parseBatchInput: vi.fn().mockReturnValue({ mode: 'sequential', tasks: [] }),
  runBatch: vi.fn().mockResolvedValue(undefined),
}));
const { mockGenerateInit } = vi.hoisted(() => ({
  mockGenerateInit: vi.fn().mockResolvedValue('# SIDECAR.md\n\nProject context'),
}));
vi.mock('../../agent/codebaseInit.js', () => ({
  generateInit: mockGenerateInit,
}));
vi.mock('../../agent/conversationAnalytics.js', () => ({
  analyzeConversation: vi.fn().mockReturnValue({}),
  formatAnalyticsReport: vi.fn().mockReturnValue('# Insights\n- pattern'),
}));
const { mockSummarize } = vi.hoisted(() => ({
  mockSummarize: vi.fn().mockResolvedValue({
    messages: [{ role: 'user', content: 'summary' }],
    freedChars: 5000,
    metadata: { turnsSummarized: 3, turnsCount: 5 },
  }),
}));
vi.mock('../../agent/conversationSummarizer.js', () => ({
  ConversationSummarizer: class {
    summarize = mockSummarize;
  },
  recordUserAuthoredText: () => undefined,
}));

describe('handleMcpStatus', () => {
  it('shows "none configured" when no servers exist', () => {
    const state = {
      mcpManager: {
        getServerStatus: () => [],
        getToolCount: () => 0,
      },
      postMessage: vi.fn(),
    };
    handleMcpStatus(state as never);
    expect(state.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        command: 'assistantMessage',
        content: expect.stringContaining('None configured'),
      }),
    );
    expect(state.postMessage).toHaveBeenCalledWith(expect.objectContaining({ command: 'done' }));
  });

  it('lists connected servers with tool counts and schema mode', () => {
    const state = {
      mcpManager: {
        getServerStatus: () => [
          {
            name: 'test-server',
            status: 'connected',
            transport: 'stdio',
            toolCount: 5,
            lazyToolSchemas: true,
            connectedSinceMs: 30000,
          },
          {
            name: 'pinned-server',
            status: 'connected',
            transport: 'stdio',
            toolCount: 2,
            lazyToolSchemas: false,
            connectedSinceMs: 30000,
          },
        ],
        getToolCount: () => 7,
      },
      postMessage: vi.fn(),
    };
    handleMcpStatus(state as never);
    const msgCall = state.postMessage.mock.calls.find(
      (c: Array<{ command: string }>) => c[0].command === 'assistantMessage',
    );
    expect(msgCall).toBeDefined();
    const content = msgCall![0].content as string;
    expect(content).toContain('test-server');
    expect(content).toContain('connected');
    expect(content).toContain('Tools: 5');
    expect(content).toContain('Schemas: lazy (describe_tool on first use)');
    expect(content).toContain('Schemas: full (alwaysLoad)');
    expect(content).toContain('Total tools');
  });

  it('shows error for failed servers', () => {
    const state = {
      mcpManager: {
        getServerStatus: () => [
          {
            name: 'broken-server',
            status: 'failed',
            transport: 'http',
            toolCount: 0,
            error: 'Connection refused',
          },
        ],
        getToolCount: () => 0,
      },
      postMessage: vi.fn(),
    };
    handleMcpStatus(state as never);
    const msgCall = state.postMessage.mock.calls.find(
      (c: Array<{ command: string }>) => c[0].command === 'assistantMessage',
    );
    expect(msgCall![0].content).toContain('Connection refused');
    expect(msgCall![0].content).toContain('failed');
  });
});

describe('handleAudit', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let handleAudit: (state: any, args: string) => Promise<void>;

  beforeEach(async () => {
    const mod = await import('./infoHandlers.js');
    handleAudit = mod.handleAudit;
  });

  it('posts error when audit log is not available', async () => {
    const state = {
      auditLog: null,
      postMessage: vi.fn(),
    };
    await handleAudit(state, '');
    expect(state.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ command: 'error', content: expect.stringContaining('not available') }),
    );
  });

  it('posts "no entries" when audit log is empty', async () => {
    const state = {
      auditLog: {
        query: vi.fn().mockResolvedValue([]),
        count: vi.fn().mockResolvedValue(0),
      },
      postMessage: vi.fn(),
    };
    await handleAudit(state, '');
    expect(state.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('No audit entries') }),
    );
  });

  it('handles "clear" argument', async () => {
    const state = {
      auditLog: {
        clear: vi.fn().mockResolvedValue(undefined),
      },
      postMessage: vi.fn(),
    };
    await handleAudit(state, 'clear');
    expect(state.auditLog.clear).toHaveBeenCalled();
    expect(state.postMessage).toHaveBeenCalledWith(expect.objectContaining({ content: 'Audit log cleared.' }));
  });
});

describe('handleInsights', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let handleInsights: (state: any) => Promise<void>;

  beforeEach(async () => {
    const mod = await import('./infoHandlers.js');
    handleInsights = mod.handleInsights;
  });

  it('posts error when audit log is not available', async () => {
    const state = {
      auditLog: null,
      postMessage: vi.fn(),
    };
    await handleInsights(state);
    expect(state.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ command: 'error', content: expect.stringContaining('not available') }),
    );
  });

  it('posts "no data" when both sources are empty', async () => {
    const state = {
      auditLog: { query: vi.fn().mockResolvedValue([]) },
      metricsCollector: { getHistory: () => [] },
      agentMemory: null,
      postMessage: vi.fn(),
    };
    await handleInsights(state);
    expect(state.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('No data for insights') }),
    );
  });

  it('generates the analytics report and posts a done frame when audit entries exist', async () => {
    const mod = await import('./infoHandlers.js');
    const state = {
      auditLog: {
        query: vi.fn().mockResolvedValue([
          {
            timestamp: '2026-04-18T12:00:00Z',
            tool: 'read_file',
            durationMs: 5,
            isError: false,
            input: {},
            result: '',
          },
        ]),
      },
      metricsCollector: { getHistory: () => [] },
      agentMemory: { queryAll: () => [] },
      postMessage: vi.fn(),
    };
    await mod.handleInsights(state as never);
    expect(state.postMessage).toHaveBeenCalledWith(expect.objectContaining({ command: 'done' }));
  });
});

describe('handleScaffold error branch', () => {
  it('posts an error when the generator returns empty', async () => {
    const { generateScaffold } = await import('../../agent/scaffold.js');
    vi.mocked(generateScaffold).mockResolvedValueOnce('');
    const mod = await import('./agentHandlers.js');
    const state = {
      client: { updateConnection: vi.fn(), updateModel: vi.fn() },
      postMessage: vi.fn(),
    };
    await mod.handleScaffold(state as never, 'component MyThing');
    expect(state.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ command: 'error', content: expect.stringContaining('Failed to generate') }),
    );
  });
});

describe('handleExplainToolDecision', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let handleExplainToolDecision: (state: any, toolCallId: string) => Promise<void>;

  beforeEach(async () => {
    const mod = await import('./agentHandlers.js');
    handleExplainToolDecision = mod.handleExplainToolDecision;
  });

  it('posts "not available" when no audit log', async () => {
    const state = {
      auditLog: null,
      postMessage: vi.fn(),
    };
    await handleExplainToolDecision(state, 'tc_123');
    expect(state.postMessage).toHaveBeenCalledWith(expect.objectContaining({ content: 'Audit log not available.' }));
  });

  it('posts "not found" when tool call ID is unknown', async () => {
    const state = {
      auditLog: { getByToolCallId: vi.fn().mockResolvedValue(null) },
      postMessage: vi.fn(),
    };
    await handleExplainToolDecision(state, 'tc_unknown');
    expect(state.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('Could not find') }),
    );
  });
});

describe('handleExecutePlan', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let handleExecutePlan: (state: any) => Promise<void>;

  beforeEach(async () => {
    const mod = await import('./agentHandlers.js');
    handleExecutePlan = mod.handleExecutePlan;
  });

  it('does nothing when no pending plan', async () => {
    const state = {
      pendingPlan: null,
      pendingPlanMessages: [],
      messages: [{ role: 'user', content: 'hello' }],
    };
    await handleExecutePlan(state);
    // Messages should be unchanged
    expect(state.messages).toEqual([{ role: 'user', content: 'hello' }]);
  });
});

describe('handleRevisePlan', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let handleRevisePlan: (state: any, feedback: string) => Promise<void>;

  beforeEach(async () => {
    const mod = await import('./agentHandlers.js');
    handleRevisePlan = mod.handleRevisePlan;
  });

  it('does nothing when no pending plan messages', async () => {
    const state = {
      pendingPlanMessages: [],
      messages: [{ role: 'user', content: 'hello' }],
    };
    await handleRevisePlan(state, 'change the approach');
    expect(state.messages).toEqual([{ role: 'user', content: 'hello' }]);
  });
});

// ---------------------------------------------------------------------------
// Integration tests — handlers that depend on LLM client or external tools
// ---------------------------------------------------------------------------

function mockClient() {
  return {
    updateConnection: vi.fn(),
    updateModel: vi.fn(),
    updateSystemPrompt: vi.fn(),
    complete: vi.fn().mockResolvedValue('Generated response'),
    getSystemPrompt: vi.fn().mockReturnValue('system prompt'),
    isLocalOllama: vi.fn().mockReturnValue(true),
  };
}

describe('handleGenerateDoc (integration)', () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
  });

  it('posts error when no active editor', async () => {
    vi.spyOn(window, 'activeTextEditor', 'get').mockReturnValue(undefined);
    const state = { postMessage: vi.fn(), client: mockClient() };
    await handleGenerateDoc(state as never);
    expect(state.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ command: 'error', content: expect.stringContaining('No active editor') }),
    );
  });

  it('generates documentation for active file', async () => {
    const mockEditor = {
      document: {
        getText: vi.fn().mockReturnValue('function foo() {}'),
        languageId: 'typescript',
        fileName: '/project/src/app.ts',
      },
      selection: { isEmpty: true },
    };
    vi.spyOn(window, 'activeTextEditor', 'get').mockReturnValue(mockEditor as never);
    const state = { postMessage: vi.fn(), client: mockClient() };
    await handleGenerateDoc(state as never);
    expect(state.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ command: 'assistantMessage', content: expect.stringContaining('Documented') }),
    );
    expect(state.postMessage).toHaveBeenCalledWith(expect.objectContaining({ command: 'done' }));
  });

  it('posts error when generateDocumentation returns null', async () => {
    mockGenerateDocumentation.mockResolvedValueOnce(null);
    const mockEditor = {
      document: {
        getText: vi.fn().mockReturnValue('function foo() {}'),
        languageId: 'typescript',
        fileName: '/project/src/app.ts',
      },
      selection: { isEmpty: true },
    };
    vi.spyOn(window, 'activeTextEditor', 'get').mockReturnValue(mockEditor as never);
    const state = { postMessage: vi.fn(), client: mockClient() };
    await handleGenerateDoc(state as never);
    expect(state.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        command: 'error',
        content: expect.stringContaining('Failed to generate documentation'),
      }),
    );
  });
});

describe('handleGenerateTests (integration)', () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
  });

  it('posts error when no active editor', async () => {
    vi.spyOn(window, 'activeTextEditor', 'get').mockReturnValue(undefined);
    const state = { postMessage: vi.fn(), client: mockClient() };
    await handleGenerateTests(state as never);
    expect(state.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ command: 'error', content: expect.stringContaining('No active editor') }),
    );
  });

  it('generates tests for active file', async () => {
    const mockEditor = {
      document: {
        getText: vi.fn().mockReturnValue('export function add(a, b) { return a + b; }'),
        languageId: 'typescript',
        fileName: '/project/src/math.ts',
      },
      selection: { isEmpty: true },
    };
    vi.spyOn(window, 'activeTextEditor', 'get').mockReturnValue(mockEditor as never);
    const state = { postMessage: vi.fn(), client: mockClient() };
    await handleGenerateTests(state as never);
    expect(state.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ command: 'assistantMessage', content: expect.stringContaining('math.ts') }),
    );
  });

  it('posts error when generateTests returns null', async () => {
    mockGenerateTests.mockResolvedValueOnce(null);
    const mockEditor = {
      document: {
        getText: vi.fn().mockReturnValue('export function add(a, b) { return a + b; }'),
        languageId: 'typescript',
        fileName: '/project/src/math.ts',
      },
      selection: { isEmpty: true },
    };
    vi.spyOn(window, 'activeTextEditor', 'get').mockReturnValue(mockEditor as never);
    const state = { postMessage: vi.fn(), client: mockClient() };
    await handleGenerateTests(state as never);
    expect(state.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ command: 'error', content: expect.stringContaining('Failed to generate tests') }),
    );
  });
});

describe('handleScaffold (integration)', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let handleScaffold: (state: any, text: string) => Promise<void>;

  beforeEach(async () => {
    vi.restoreAllMocks();
    const mod = await import('./agentHandlers.js');
    handleScaffold = mod.handleScaffold;
  });

  it('lists templates when no type given', async () => {
    const state = { postMessage: vi.fn(), client: mockClient() };
    await handleScaffold(state, '');
    expect(state.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ command: 'assistantMessage', content: expect.stringContaining('Available templates') }),
    );
  });

  it('generates scaffold for a given template type', async () => {
    vi.spyOn(window, 'activeTextEditor', 'get').mockReturnValue(undefined);
    const state = { postMessage: vi.fn(), client: mockClient() };
    await handleScaffold(state, 'component UserCard');
    expect(state.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ command: 'assistantMessage', content: expect.stringContaining('MyComponent') }),
    );
  });
});

describe('handleLint (integration)', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let handleLint: (state: any, command?: string) => Promise<void>;

  beforeEach(async () => {
    vi.restoreAllMocks();
    const mod = await import('./infoHandlers.js');
    handleLint = mod.handleLint;
  });

  it('posts success for passing lint', async () => {
    const state = { postMessage: vi.fn() };
    await handleLint(state);
    expect(state.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ command: 'assistantMessage', content: expect.stringContaining('Lint passed') }),
    );
    expect(state.postMessage).toHaveBeenCalledWith(expect.objectContaining({ command: 'done' }));
  });
});

describe('handleDeps (integration)', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let handleDeps: (state: any) => Promise<void>;

  beforeEach(async () => {
    vi.restoreAllMocks();
    const mod = await import('./infoHandlers.js');
    handleDeps = mod.handleDeps;
  });

  it('opens a document with the dependency report', async () => {
    const mockDoc = {};
    vi.spyOn(workspace, 'openTextDocument').mockResolvedValue(mockDoc as never);
    vi.spyOn(window, 'showTextDocument').mockResolvedValue(undefined as never);
    const state = { postMessage: vi.fn() };
    await handleDeps(state);
    expect(workspace.openTextDocument).toHaveBeenCalledWith(expect.objectContaining({ language: 'markdown' }));
    expect(state.postMessage).toHaveBeenCalledWith(expect.objectContaining({ command: 'done' }));
  });
});

describe('handleContext (integration)', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let handleContext: (state: any) => Promise<void>;

  beforeEach(async () => {
    vi.restoreAllMocks();
    const mod = await import('./infoHandlers.js');
    handleContext = mod.handleContext;
  });

  it('opens a context report document', async () => {
    const mockDoc = {};
    vi.spyOn(workspace, 'openTextDocument').mockResolvedValue(mockDoc as never);
    vi.spyOn(window, 'showTextDocument').mockResolvedValue(undefined as never);
    const state = {
      postMessage: vi.fn(),
      client: { getSystemPrompt: () => 'test prompt' },
      messages: [],
      metricsCollector: { getHistory: () => [] },
    };
    await handleContext(state);
    expect(workspace.openTextDocument).toHaveBeenCalled();
  });
});

describe('handleExplainToolDecision (integration)', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let handleExplainToolDecision: (state: any, toolCallId: string) => Promise<void>;

  beforeEach(async () => {
    vi.restoreAllMocks();
    const mod = await import('./agentHandlers.js');
    handleExplainToolDecision = mod.handleExplainToolDecision;
  });

  it('generates explanation for a found audit entry', async () => {
    const state = {
      auditLog: {
        getByToolCallId: vi.fn().mockResolvedValue({
          tool: 'read_file',
          input: { path: 'src/app.ts' },
          result: 'file contents here',
          isError: false,
          durationMs: 50,
        }),
      },
      client: mockClient(),
      postMessage: vi.fn(),
    };
    await handleExplainToolDecision(state, 'tc_123');
    expect(state.client.complete).toHaveBeenCalled();
    expect(state.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ command: 'assistantMessage', content: expect.stringContaining('read_file') }),
    );
  });

  it('handles LLM failure gracefully', async () => {
    const state = {
      auditLog: {
        getByToolCallId: vi.fn().mockResolvedValue({
          tool: 'grep',
          input: { pattern: 'TODO' },
          result: 'matches',
          isError: false,
          durationMs: 10,
        }),
      },
      client: {
        ...mockClient(),
        complete: vi.fn().mockRejectedValue(new Error('Model unavailable')),
      },
      postMessage: vi.fn(),
    };
    await handleExplainToolDecision(state, 'tc_456');
    expect(state.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('Could not generate explanation') }),
    );
  });
});

// ---------------------------------------------------------------------------
// handleResume
//
// /resume is the recovery path for a stream that failed mid-turn. The
// agent loop stashed `state.pendingPartialAssistant` on failure; this
// handler re-dispatches the last turn with a "continue from here" hint
// synthesized from the partial. Tests cover:
//   - no partial → user sees a "nothing to resume" message, done
//   - partial present → pendingPartialAssistant is cleared + handleUser
//     Message fires with a hint containing the partial preview
//   - long partial → preview is truncated in the hint
// ---------------------------------------------------------------------------
// vi.mock factories are hoisted above imports — use vi.hoisted to share
// the spy between the factory (which runs at module-load) and the test
// assertions (which run later). Without this, the factory closes over an
// undefined variable.
const { mockHandleUserMessage, mockBuildSystemPrompt } = vi.hoisted(() => ({
  mockHandleUserMessage: vi.fn(),
  mockBuildSystemPrompt: vi.fn(async () => ({
    systemPrompt: 'CHAT SYSTEM PROMPT',
    contextLength: null,
    matchedSkill: null,
  })),
}));
vi.mock('./chatHandlers.js', async () => {
  const actual = await vi.importActual<typeof import('./chatHandlers.js')>('./chatHandlers.js');
  return {
    ...actual,
    handleUserMessage: (state: unknown, text: string, options?: unknown) => mockHandleUserMessage(state, text, options),
    buildSystemPromptForRun: (...args: unknown[]) => mockBuildSystemPrompt(...(args as [])),
  };
});

describe('handleExecutePlan (happy path)', () => {
  beforeEach(() => {
    mockHandleUserMessage.mockClear();
  });

  it('dispatches the pending plan through handleUserMessage and clears the pending slots', async () => {
    const mod = await import('./agentHandlers.js');
    const state = {
      pendingPlan: 'Step 1 — do X',
      pendingPlanMessages: [{ role: 'user', content: 'original ask' }],
      messages: [],
      saveHistory: vi.fn(),
    };
    await mod.handleExecutePlan(state as never);
    expect(mockHandleUserMessage).toHaveBeenCalledOnce();
    // Plan + execute instruction were both appended before the clear.
    expect(state.pendingPlan).toBeNull();
    expect(state.pendingPlanMessages).toEqual([]);
    // The messages array was populated from the pendingPlanMessages copy
    // (which grew by one: the "execute the plan" instruction message).
    expect(state.messages.length).toBeGreaterThan(0);
    // saveHistory must be called before handleUserMessage so the reassigned
    // messages survive any crash inside handleUserMessage.
    expect(state.saveHistory).toHaveBeenCalled();
  });
});

// #110: these wrote agentMode to GLOBAL settings and back around the run.
describe('plan execute/revise leave settings alone', () => {
  beforeEach(() => {
    mockHandleUserMessage.mockClear();
  });

  it.each(['execute', 'revise'] as const)('%s runs out of plan mode without writing agentMode', async (action) => {
    const update = vi.fn().mockResolvedValue(undefined);
    vi.spyOn(workspace, 'getConfiguration').mockReturnValue({
      get: (key: string, def?: unknown) => (key === 'agentMode' ? 'plan' : def),
      update,
      has: () => false,
      inspect: () => undefined,
    } as unknown as ReturnType<typeof workspace.getConfiguration>);
    const mod = await import('./agentHandlers.js');
    const state = {
      pendingPlan: 'Step 1',
      pendingPlanMessages: [{ role: 'user', content: 'ask' }],
      messages: [],
      saveHistory: vi.fn(),
    };

    if (action === 'execute') await mod.handleExecutePlan(state as never);
    else await mod.handleRevisePlan(state as never, 'shorter');

    expect(mockHandleUserMessage).toHaveBeenCalledWith(state, '', { leavePlanMode: true });
    expect(update).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});

describe('handleRevisePlan (happy path)', () => {
  beforeEach(() => {
    mockHandleUserMessage.mockClear();
  });

  it('appends feedback, calls handleUserMessage, and clears pending slots', async () => {
    const mod = await import('./agentHandlers.js');
    const state = {
      pendingPlan: 'current plan',
      pendingPlanMessages: [{ role: 'user', content: 'original ask' }],
      messages: [],
      saveHistory: vi.fn(),
    };
    await mod.handleRevisePlan(state as never, 'try a different approach');
    expect(mockHandleUserMessage).toHaveBeenCalledOnce();
    expect(state.pendingPlan).toBeNull();
    expect(state.pendingPlanMessages).toEqual([]);
    // Last message in state.messages carries the feedback.
    const last = state.messages[state.messages.length - 1] as { content: string };
    expect(last.content).toContain('try a different approach');
    // saveHistory must fire before handleUserMessage for the same reason as ExecutePlan.
    expect(state.saveHistory).toHaveBeenCalled();
  });
});

describe('handleUsage', () => {
  it('handles an empty metrics history without crashing', async () => {
    const mod = await import('./infoHandlers.js');
    const state = { metricsCollector: { getHistory: () => [] } };
    await mod.handleUsage(state as never);
  });
});

describe('handleInsight', () => {
  it('renders an insight report without throwing', async () => {
    const mod = await import('./infoHandlers.js');
    const state = { metricsCollector: { getHistory: () => [] } };
    await mod.handleInsight(state as never);
  });
});

describe('handleSpec', () => {
  it('posts the generated spec and calls saveSpec on success', async () => {
    const { generateSpec, saveSpec } = await import('../../agent/specDriven.js');
    vi.mocked(generateSpec).mockResolvedValueOnce('## Spec\n- A');
    vi.mocked(saveSpec).mockResolvedValueOnce(undefined);
    const mod = await import('./agentHandlers.js');
    const state = {
      client: { updateConnection: vi.fn(), updateModel: vi.fn() },
      sidecarDir: { isReady: () => true },
      postMessage: vi.fn(),
    };
    await mod.handleSpec(state as never, 'describe an auth flow');
    expect(state.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ command: 'assistantMessage', content: expect.stringContaining('## Spec') }),
    );
    expect(saveSpec).toHaveBeenCalled();
  });

  it('posts an error when spec generation returns empty', async () => {
    const { generateSpec } = await import('../../agent/specDriven.js');
    vi.mocked(generateSpec).mockResolvedValueOnce('');
    const mod = await import('./agentHandlers.js');
    const state = {
      client: { updateConnection: vi.fn(), updateModel: vi.fn() },
      postMessage: vi.fn(),
    };
    await mod.handleSpec(state as never, 'nothing to spec');
    expect(state.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ command: 'error', content: expect.stringContaining('Failed to generate spec') }),
    );
  });
});

describe('handleBatch', () => {
  it('posts a "nothing to do" no-op when parseBatchInput returns no tasks', async () => {
    const { parseBatchInput } = await import('../../agent/batch.js');
    vi.mocked(parseBatchInput).mockReturnValueOnce({ mode: 'sequential', tasks: [] });
    const mod = await import('./agentHandlers.js');
    const state = {
      client: { updateConnection: vi.fn(), updateModel: vi.fn(), updateSystemPrompt: vi.fn() },
      postMessage: vi.fn(),
    };
    await mod.handleBatch(state as never, 'no tasks');
    expect(state.postMessage).not.toHaveBeenCalled();
  });

  it('runs the batch and posts start/complete frames when tasks are supplied', async () => {
    const { parseBatchInput, runBatch } = await import('../../agent/batch.js');
    vi.mocked(parseBatchInput).mockReturnValueOnce({
      mode: 'parallel',
      tasks: [{ id: 0, prompt: 't1' }],
    } as never);
    vi.mocked(runBatch).mockImplementationOnce((async (
      _client: unknown,
      _tasks: unknown,
      _mode: unknown,
      reporter: (id: number, s: string, r: string) => void,
    ) => {
      reporter(0, 'ok', 'task output');
      return [];
    }) as never);
    const mod = await import('./agentHandlers.js');
    const state = {
      client: { updateConnection: vi.fn(), updateModel: vi.fn(), updateSystemPrompt: vi.fn() },
      postMessage: vi.fn(),
      agentLogger: {},
      mcpManager: {},
    };
    await mod.handleBatch(state as never, '//parallel\n- t1');
    const starts = state.postMessage.mock.calls.filter((c: unknown[]) =>
      ((c[0] as { content?: string }).content ?? '').includes('Starting batch'),
    );
    expect(starts.length).toBe(1);
    expect(state.postMessage).toHaveBeenCalledWith(expect.objectContaining({ command: 'done' }));
    expect(runBatch).toHaveBeenCalled();
  });

  // /batch never showed the run as busy, so the panel had no Stop for it (#419).
  it('shows the run as busy while it runs, so Stop reaches it', async () => {
    const { parseBatchInput, runBatch } = await import('../../agent/batch.js');
    vi.mocked(parseBatchInput).mockReturnValueOnce({ mode: 'sequential', tasks: [{ id: 0, prompt: 't' }] } as never);
    const mod = await import('./agentHandlers.js');
    const state = {
      client: { updateConnection: vi.fn(), updateModel: vi.fn(), updateSystemPrompt: vi.fn() },
      postMessage: vi.fn(),
      abortController: null as AbortController | null,
    };
    let busyDuringRun = false;
    vi.mocked(runBatch).mockImplementationOnce((async () => {
      busyDuringRun = state.postMessage.mock.calls.some(
        (c: unknown[]) =>
          (c[0] as { command?: string; isLoading?: boolean }).command === 'setLoading' &&
          (c[0] as { isLoading?: boolean }).isLoading === true,
      );
      return [];
    }) as never);
    await mod.handleBatch(state as never, '- t');
    expect(busyDuringRun).toBe(true);
    expect(state.postMessage).toHaveBeenLastCalledWith({ command: 'setLoading', isLoading: false });
  });

  // /batch used to pass only a logger, the MCP manager and the approval mode:
  // review-mode writes hit disk unreviewed, and with no confirmFn every
  // cautious-mode approval was denied.
  it("runs the batch with the chat run's approval UI, review queue and mode rules", async () => {
    const { parseBatchInput, runBatch } = await import('../../agent/batch.js');
    vi.mocked(parseBatchInput).mockReturnValueOnce({ mode: 'sequential', tasks: [{ id: 0, prompt: 't' }] } as never);
    vi.mocked(runBatch).mockResolvedValueOnce([] as never);
    const mod = await import('./agentHandlers.js');
    const pendingEdits = {};
    const changelog = {};
    const state = {
      client: { updateConnection: vi.fn(), updateModel: vi.fn(), updateSystemPrompt: vi.fn() },
      postMessage: vi.fn(),
      requestConfirm: vi.fn().mockResolvedValue('Allow'),
      requestClarification: vi.fn(),
      pendingEdits,
      changelog,
    };
    await mod.handleBatch(state as never, 't');
    const options = vi.mocked(runBatch).mock.calls.at(-1)![5]!;
    expect(options.pendingEdits).toBe(pendingEdits);
    expect(options.changelog).toBe(changelog);
    expect(options.modeToolPermissions).toBeDefined();
    expect(await options.confirmFn!('ok?', ['Allow', 'Deny'])).toBe('Allow');
    expect(state.requestConfirm).toHaveBeenCalled();
  });

  // #120: /batch set no system prompt, so it ran under whatever the last
  // command (/init, /doc, ...) left on the shared client.
  it("runs the batch under the chat system prompt, not the last command's", async () => {
    const { parseBatchInput, runBatch } = await import('../../agent/batch.js');
    vi.mocked(parseBatchInput).mockReturnValueOnce({ mode: 'sequential', tasks: ['fix a', 'fix b'] } as never);
    let promptAtRun = '';
    const client = {
      updateConnection: vi.fn(),
      updateModel: vi.fn(),
      prompt: 'INIT SYSTEM PROMPT',
      updateSystemPrompt(p: string) {
        this.prompt = p;
      },
    };
    vi.mocked(runBatch).mockImplementationOnce((async () => {
      promptAtRun = client.prompt;
      return [];
    }) as never);
    const mod = await import('./agentHandlers.js');
    await mod.handleBatch({ client, postMessage: vi.fn() } as never, 'fix a\nfix b');
    expect(promptAtRun).toBe('CHAT SYSTEM PROMPT');
    expect((mockBuildSystemPrompt.mock.calls.at(-1) as unknown[])[2]).toBe('fix a\nfix b');
  });

  it('reports a batch interruption as AbortError without surfacing a generic failure', async () => {
    const { parseBatchInput, runBatch } = await import('../../agent/batch.js');
    vi.mocked(parseBatchInput).mockReturnValueOnce({
      mode: 'sequential',
      tasks: [{ id: 0, prompt: 't' }],
    } as never);
    const abort = Object.assign(new Error('aborted'), { name: 'AbortError' });
    vi.mocked(runBatch).mockRejectedValueOnce(abort);
    const mod = await import('./agentHandlers.js');
    const state = {
      client: { updateConnection: vi.fn(), updateModel: vi.fn(), updateSystemPrompt: vi.fn() },
      postMessage: vi.fn(),
    };
    await mod.handleBatch(state as never, 'anything');
    const interrupted = state.postMessage.mock.calls.find((c: unknown[]) =>
      ((c[0] as { content?: string }).content ?? '').includes('Batch interrupted'),
    );
    expect(interrupted).toBeDefined();
  });
});

describe('handleAudit (formatted report)', () => {
  it('renders a markdown table and filter footer when entries exist', async () => {
    const mod = await import('./infoHandlers.js');
    const state = {
      auditLog: {
        query: vi.fn().mockResolvedValue([
          {
            timestamp: '2026-04-18T12:34:56Z',
            tool: 'read_file',
            durationMs: 12,
            isError: false,
            input: { path: 'src/foo.ts' },
            result: 'file contents...',
          },
          {
            timestamp: '2026-04-18T12:35:00Z',
            tool: 'run_command',
            durationMs: 200,
            isError: true,
            input: { cmd: 'ls' },
            result: 'permission denied',
          },
        ]),
        count: vi.fn().mockResolvedValue(2),
      },
      postMessage: vi.fn(),
    };
    await mod.handleAudit(state as never, 'errors');
    // Table was posted as a markdown document; a done frame is always
    // fired afterwards.
    expect(state.postMessage).toHaveBeenCalledWith(expect.objectContaining({ command: 'done' }));
    expect(state.auditLog.query).toHaveBeenCalledWith(expect.objectContaining({ errorsOnly: true }));
  });

  it('parses tool: / last: / since: filter segments into the query', async () => {
    const mod = await import('./infoHandlers.js');
    const state = {
      auditLog: {
        query: vi.fn().mockResolvedValue([]),
        count: vi.fn().mockResolvedValue(0),
      },
      postMessage: vi.fn(),
    };
    await mod.handleAudit(state as never, 'tool:grep last:5 since:2026-01-01');
    expect(state.auditLog.query).toHaveBeenCalledWith(
      expect.objectContaining({ tool: 'grep', limit: 5, since: '2026-01-01' }),
    );
  });
});

describe('handleResume', () => {
  beforeEach(() => {
    mockHandleUserMessage.mockClear();
  });

  it('posts a "no partial to resume" message and exits when pendingPartialAssistant is null', async () => {
    const state = {
      pendingPartialAssistant: null as string | null,
      postMessage: vi.fn(),
    };
    await handleResume(state as never);
    expect(state.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ command: 'assistantMessage', content: expect.stringContaining('No partial response') }),
    );
    expect(state.postMessage).toHaveBeenCalledWith(expect.objectContaining({ command: 'done' }));
    expect(mockHandleUserMessage).not.toHaveBeenCalled();
  });

  it('posts the same "no partial" message when pendingPartialAssistant is an empty string', async () => {
    const state = {
      pendingPartialAssistant: '' as string | null,
      postMessage: vi.fn(),
    };
    await handleResume(state as never);
    expect(state.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('No partial response') }),
    );
    expect(mockHandleUserMessage).not.toHaveBeenCalled();
  });

  it('re-dispatches via handleUserMessage with a hint containing the captured partial', async () => {
    const state = {
      pendingPartialAssistant: 'Here is the partial response before crash' as string | null,
      postMessage: vi.fn(),
    };
    await handleResume(state as never);
    expect(mockHandleUserMessage).toHaveBeenCalledOnce();
    const [, hint] = mockHandleUserMessage.mock.calls[0];
    expect(hint).toContain('cut off mid-stream');
    expect(hint).toContain('Here is the partial response before crash');
    expect(hint).toContain('continue from exactly where you left off');
  });

  it('clears pendingPartialAssistant before dispatching so a second failure does not replay the old partial', async () => {
    const state = {
      pendingPartialAssistant: 'stale partial' as string | null,
      postMessage: vi.fn(),
    };
    await handleResume(state as never);
    expect(state.pendingPartialAssistant).toBeNull();
  });

  it('truncates a large partial in the preview but passes the full partial context into the hint header', async () => {
    const hugePartial = 'x'.repeat(1000);
    const state = {
      pendingPartialAssistant: hugePartial as string | null,
      postMessage: vi.fn(),
    };
    await handleResume(state as never);
    const [, hint] = mockHandleUserMessage.mock.calls[0];
    // Preview capped at 600 chars + a truncated marker.
    expect(hint).toContain('partial truncated');
    // Hint still contains a chunk of the partial (up to the cap).
    expect(hint).toContain('x'.repeat(100));
  });
});

describe('handleListMemories', () => {
  it('posts error when agentMemory is not enabled', () => {
    const state = { agentMemory: null, postMessage: vi.fn() };
    handleListMemories(state as never);
    expect(state.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ command: 'assistantMessage', content: expect.stringContaining('not enabled') }),
    );
  });

  it('posts "no memories" message when memory is empty', () => {
    const state = {
      agentMemory: { queryAll: () => [], getStats: () => ({ totalCount: 0 }) },
      postMessage: vi.fn(),
    };
    handleListMemories(state as never);
    expect(state.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('No agent memories') }),
    );
  });

  it('posts a table summary when memories are present', () => {
    const state = {
      agentMemory: {
        queryAll: () => [
          { type: 'code_pattern', content: 'prefer async/await', useCount: 3 },
          { type: 'code_pattern', content: 'use strict equality', useCount: 1 },
          { type: 'error_fix', content: 'fix null deref', useCount: 2 },
        ],
        getStats: () => ({ totalCount: 3 }),
      },
      postMessage: vi.fn(),
    };
    handleListMemories(state as never);
    const call = (state.postMessage as ReturnType<typeof vi.fn>).mock.calls[0];
    const content: string = call[0].content;
    expect(content).toContain('3 entries');
    expect(content).toContain('code_pattern');
    expect(content).toContain('error_fix');
  });
});

describe('handleSearchMemories', () => {
  it('posts error when agentMemory is disabled', () => {
    const state = { agentMemory: null, postMessage: vi.fn() };
    handleSearchMemories(state as never, 'anything');
    expect(state.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('not enabled') }),
    );
  });

  it('posts "no results" when search returns nothing', () => {
    const state = {
      agentMemory: { search: () => [] },
      postMessage: vi.fn(),
    };
    handleSearchMemories(state as never, 'unknown query');
    expect(state.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('No memories found') }),
    );
  });

  it('formats results with type badges', () => {
    const state = {
      agentMemory: {
        search: () => [{ type: 'code_pattern', content: 'use async/await patterns', useCount: 5 }],
      },
      postMessage: vi.fn(),
    };
    handleSearchMemories(state as never, 'async');
    const content: string = (state.postMessage as ReturnType<typeof vi.fn>).mock.calls[0][0].content;
    expect(content).toContain('[code_pattern]');
    expect(content).toContain('5x');
  });

  it('truncates long memory content in results', () => {
    const longContent = 'x'.repeat(200);
    const state = {
      agentMemory: { search: () => [{ type: 't', content: longContent, useCount: 1 }] },
      postMessage: vi.fn(),
    };
    handleSearchMemories(state as never, 'x');
    const content: string = (state.postMessage as ReturnType<typeof vi.fn>).mock.calls[0][0].content;
    expect(content).toContain('...');
    expect(content.length).toBeLessThan(longContent.length + 100);
  });
});

describe('handleGetSkillsForMenu', () => {
  it('posts empty skillsMenu when skillLoader is absent', () => {
    const state = { skillLoader: undefined, postMessage: vi.fn() };
    handleGetSkillsForMenu(state as never);
    expect(state.postMessage).toHaveBeenCalledWith({ command: 'skillsMenu', skills: [] });
  });

  it('maps skills to id/name/description', () => {
    const state = {
      skillLoader: {
        getAll: () => [{ id: 'fix', name: 'Fix', description: 'Auto-fix issues', system: '' }],
      },
      postMessage: vi.fn(),
    };
    handleGetSkillsForMenu(state as never);
    expect(state.postMessage).toHaveBeenCalledWith({
      command: 'skillsMenu',
      skills: [{ id: 'fix', name: 'Fix', description: 'Auto-fix issues' }],
    });
  });
});

describe('handleToggleVerbose', () => {
  let update: ReturnType<typeof vi.fn>;
  let inspected: Record<string, unknown> | undefined;
  beforeEach(() => {
    update = vi.fn().mockResolvedValue(undefined);
    inspected = undefined;
    vi.spyOn(workspace, 'getConfiguration').mockReturnValue({
      get: (key: string, def?: unknown) => (key === 'verboseMode' ? false : def),
      update,
      has: () => false,
      inspect: () => inspected,
    } as unknown as ReturnType<typeof workspace.getConfiguration>);
  });

  it('toggles verbose off→on and posts "on" message', async () => {
    const state = { postMessage: vi.fn() };
    await handleToggleVerbose(state as never);
    const call = (state.postMessage as ReturnType<typeof vi.fn>).mock.calls.find(
      (c: unknown[]) => (c[0] as { command?: string }).command === 'assistantMessage',
    );
    expect(call?.[0].content).toContain('on');
    expect(state.postMessage).toHaveBeenCalledWith({ command: 'done' });
    expect(update).toHaveBeenCalledWith('verboseMode', expect.any(Boolean), ConfigurationTarget.Global);
  });

  it('writes the workspace value when the workspace sets one (#419)', async () => {
    // A Global write under a workspace value left verbose mode unchanged.
    inspected = { workspaceValue: false };
    await handleToggleVerbose({ postMessage: vi.fn() } as never);
    expect(update).toHaveBeenCalledWith('verboseMode', expect.any(Boolean), ConfigurationTarget.Workspace);
  });
});

describe('handleSetThinkingLevel (header Thinking picker, #655)', () => {
  let update: ReturnType<typeof vi.fn>;
  let inspected: Record<string, unknown> | undefined;
  let values: Record<string, unknown>;
  beforeEach(() => {
    update = vi.fn().mockResolvedValue(undefined);
    inspected = undefined;
    values = {};
    invalidateConfigCache();
    vi.spyOn(workspace, 'getConfiguration').mockReturnValue({
      get: (key: string, def?: unknown) => (key in values ? values[key] : def),
      update,
      has: () => false,
      inspect: () => inspected,
    } as unknown as ReturnType<typeof workspace.getConfiguration>);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('writes the chosen level to thinking.effort', async () => {
    await handleSetThinkingLevel({ postMessage: vi.fn() } as never, 'medium');
    expect(update).toHaveBeenLastCalledWith('thinking.effort', 'medium', ConfigurationTarget.Global);
  });

  it('writes default for a value it does not know', async () => {
    await handleSetThinkingLevel({ postMessage: vi.fn() } as never, 'turbo');
    expect(update).toHaveBeenLastCalledWith('thinking.effort', 'default', ConfigurationTarget.Global);
  });

  it('turns the older on/off setting off, so it cannot override the pick', async () => {
    values = { 'ollama.disableThinking': true };
    await handleSetThinkingLevel({ postMessage: vi.fn() } as never, 'high');
    expect(update).toHaveBeenCalledWith('thinking.effort', 'high', ConfigurationTarget.Global);
    expect(update).toHaveBeenCalledWith('ollama.disableThinking', false, ConfigurationTarget.Global);
  });

  it('writes the scope that already holds the value, like /verbose (#419)', async () => {
    inspected = { workspaceValue: 'low' };
    await handleSetThinkingLevel({ postMessage: vi.fn() } as never, 'high');
    expect(update).toHaveBeenCalledWith('thinking.effort', 'high', ConfigurationTarget.Workspace);
  });

  it('a failed write sends the picker back to the stored state and reports it', async () => {
    // No Ollama to ask for the model's levels.
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    update.mockRejectedValueOnce(new Error('read-only settings'));
    const state = { postMessage: vi.fn() };
    await handleSetThinkingLevel(state as never, 'off');
    const sent = state.postMessage.mock.calls.map((c: unknown[]) => c[0] as { command: string });
    expect(sent.map((m) => m.command)).toEqual(['thinkingState', 'error']);
    expect(sent[0]).toMatchObject({ thinkingLevel: 'default' });
  });
});

describe('handleCompactContext', () => {
  it('posts "already minimal" when fewer than 4 messages', async () => {
    const state = {
      messages: [{ role: 'user', content: 'hello' }],
      postMessage: vi.fn(),
    };
    await handleCompactContext(state as never);
    expect(state.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('already minimal') }),
    );
    expect(state.postMessage).toHaveBeenCalledWith({ command: 'done' });
  });

  it('compacts context and posts freed-token message when summarizer returns freedChars > 0', async () => {
    const state = {
      messages: Array.from({ length: 6 }, (_, i) => ({ role: i % 2 === 0 ? 'user' : 'assistant', content: 'msg' })),
      client: {},
      saveHistory: vi.fn(),
      postMessage: vi.fn(),
    };
    await handleCompactContext(state as never);
    expect(state.saveHistory).toHaveBeenCalled();
    const successCall = (state.postMessage as ReturnType<typeof vi.fn>).mock.calls.find((c: unknown[]) =>
      ((c[0] as { content?: string }).content ?? '').includes('summarized'),
    );
    expect(successCall).toBeDefined();
    expect(state.postMessage).toHaveBeenCalledWith({ command: 'done' });
  });

  it('posts "already compact" when summarizer returns freedChars = 0', async () => {
    mockSummarize.mockResolvedValueOnce({
      messages: [],
      freedChars: 0,
      metadata: { turnsSummarized: 0, turnsCount: 5 },
    });
    const state = {
      messages: Array.from({ length: 6 }, (_, i) => ({ role: i % 2 === 0 ? 'user' : 'assistant', content: 'x' })),
      client: {},
      saveHistory: vi.fn(),
      postMessage: vi.fn(),
    };
    await handleCompactContext(state as never);
    const compactCall = (state.postMessage as ReturnType<typeof vi.fn>).mock.calls.find((c: unknown[]) =>
      ((c[0] as { content?: string }).content ?? '').includes('already compact'),
    );
    expect(compactCall).toBeDefined();
  });

  it('posts a "compaction failed" error when summarizer throws', async () => {
    mockSummarize.mockRejectedValueOnce(new Error('LLM timeout'));
    const state = {
      messages: Array.from({ length: 6 }, (_, i) => ({ role: i % 2 === 0 ? 'user' : 'assistant', content: 'x' })),
      client: {},
      postMessage: vi.fn(),
    };
    await handleCompactContext(state as never);
    const errCall = (state.postMessage as ReturnType<typeof vi.fn>).mock.calls.find((c: unknown[]) =>
      ((c[0] as { content?: string }).content ?? '').includes('Compaction failed'),
    );
    expect(errCall).toBeDefined();
  });
});

describe('handleBatch (non-abort error path)', () => {
  it('posts a batch error message for non-abort errors', async () => {
    const { parseBatchInput, runBatch } = await import('../../agent/batch.js');
    vi.mocked(parseBatchInput).mockReturnValueOnce({
      mode: 'sequential',
      tasks: [{ id: 0, prompt: 't' }],
    } as never);
    vi.mocked(runBatch).mockRejectedValueOnce(new Error('network timeout'));
    const mod = await import('./agentHandlers.js');
    const state = {
      client: { updateConnection: vi.fn(), updateModel: vi.fn() },
      postMessage: vi.fn(),
    };
    await mod.handleBatch(state as never, 'anything');
    const errCall = (state.postMessage as ReturnType<typeof vi.fn>).mock.calls.find((c: unknown[]) =>
      ((c[0] as { content?: string }).content ?? '').includes('Batch error'),
    );
    expect(errCall).toBeDefined();
  });
});

describe('handleInit', () => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let handleInit: (state: any) => Promise<void>;

  beforeEach(async () => {
    vi.restoreAllMocks();
    const mod = await import('./agentHandlers.js');
    handleInit = mod.handleInit;
  });

  it('posts cancellation message when SIDECAR.md exists and user cancels', async () => {
    vi.spyOn(workspace.fs, 'stat').mockResolvedValueOnce({ type: 1, size: 100 } as never);
    vi.spyOn(window, 'showWarningMessage').mockResolvedValueOnce('Cancel' as never);
    const state = {
      sidecarDir: { isReady: () => false },
      postMessage: vi.fn(),
      client: { updateConnection: vi.fn(), updateModel: vi.fn() },
    };
    await handleInit(state);
    expect(state.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('cancelled') }),
    );
    expect(state.postMessage).toHaveBeenCalledWith(expect.objectContaining({ command: 'done' }));
  });

  it('posts error when generateInit returns null', async () => {
    vi.spyOn(workspace.fs, 'stat').mockRejectedValueOnce(new Error('not found'));
    mockGenerateInit.mockResolvedValueOnce(null);
    const state = {
      sidecarDir: { isReady: () => false },
      postMessage: vi.fn(),
      client: { updateConnection: vi.fn(), updateModel: vi.fn() },
      workspaceIndex: {},
    };
    await handleInit(state);
    expect(state.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ command: 'error', content: expect.stringContaining('Failed to generate') }),
    );
  });

  it('generates and saves SIDECAR.md on the success path', async () => {
    vi.spyOn(workspace.fs, 'stat')
      .mockRejectedValueOnce(new Error('not found'))
      .mockRejectedValueOnce(new Error('not found'));
    vi.spyOn(workspace.fs, 'createDirectory').mockResolvedValueOnce(undefined);
    vi.spyOn(workspace.fs, 'writeFile').mockResolvedValueOnce(undefined);
    mockGenerateInit.mockResolvedValueOnce('# SIDECAR.md\n\nContext here');
    const mockDoc = {
      validateRange: vi.fn().mockReturnValue({}),
      lineCount: 1,
      save: vi.fn().mockResolvedValue(true),
      uri: { fsPath: '/mock/.sidecar/SIDECAR.md' },
    };
    vi.spyOn(workspace, 'openTextDocument').mockResolvedValueOnce(mockDoc as never);
    (workspace as unknown as Record<string, unknown>).applyEdit = vi.fn().mockResolvedValue(true);
    vi.spyOn(window, 'showTextDocument').mockResolvedValueOnce(undefined as never);
    const state = {
      sidecarDir: { isReady: () => false },
      postMessage: vi.fn(),
      client: { updateConnection: vi.fn(), updateModel: vi.fn() },
      workspaceIndex: {},
    };
    await handleInit(state);
    expect(state.postMessage).toHaveBeenCalledWith(expect.objectContaining({ command: 'done' }));
    expect(state.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ command: 'assistantMessage', content: expect.stringContaining('SIDECAR.md') }),
    );
  });
});

// #563: two races in the chat state.
describe('chat-state races (#563)', () => {
  it("/batch's cleanup leaves a newer run's controller and spinner alone", async () => {
    const { parseBatchInput, runBatch } = await import('../../agent/batch.js');
    // Earlier tests leave one-shot mocks queued; this one needs its own.
    vi.mocked(parseBatchInput).mockReset();
    vi.mocked(runBatch).mockReset();
    vi.mocked(parseBatchInput).mockReturnValue({ mode: 'sequential', tasks: [{ id: 0, prompt: 't' }] } as never);
    const mod = await import('./agentHandlers.js');
    const state = {
      client: { updateConnection: vi.fn(), updateModel: vi.fn(), updateSystemPrompt: vi.fn() },
      postMessage: vi.fn(),
      abortController: null as AbortController | null,
    };
    const newer = new AbortController();
    vi.mocked(runBatch).mockImplementation((async () => {
      state.abortController = newer; // a chat message started its own run mid-batch
      return [];
    }) as never);
    await mod.handleBatch(state as never, '- t');
    expect(state.abortController).toBe(newer);
    expect(state.postMessage).not.toHaveBeenCalledWith({ command: 'setLoading', isLoading: false });
  });

  it('/compact drops its summary when the conversation changed while it ran', async () => {
    const messages = Array.from({ length: 6 }, (_, i) => ({ role: i % 2 === 0 ? 'user' : 'assistant', content: 'm' }));
    const state = { messages, chatGeneration: 0, client: {}, saveHistory: vi.fn(), postMessage: vi.fn() };
    mockSummarize.mockImplementationOnce(async () => {
      state.chatGeneration++; // New chat during the summary
      return {
        messages: [{ role: 'user', content: 'summary' }],
        freedChars: 900,
        metadata: { turnsSummarized: 3, turnsCount: 5 },
      };
    });
    await handleCompactContext(state as never);
    expect(state.messages).toHaveLength(6);
    expect(state.saveHistory).not.toHaveBeenCalled();
    expect(state.postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('Compaction discarded') }),
    );
  });
});
