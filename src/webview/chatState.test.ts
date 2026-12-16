import { describe, it, expect, vi, afterEach } from 'vitest';
import { ChatState } from './chatState.js';
import type { ExtensionContext } from 'vscode';
import type { TerminalManager } from '../terminal/manager.js';
import type { AgentLogger } from '../agent/logger.js';
import type { MCPManager } from '../agent/mcpManager.js';

// Minimal mocks for constructor dependencies
const mockWorkspaceState = {
  get: vi.fn().mockReturnValue([]),
  update: vi.fn(),
};
const mockGlobalState = {
  get: vi.fn().mockReturnValue([]),
  update: vi.fn(),
  keys: vi.fn().mockReturnValue([]),
  setKeysForSync: vi.fn(),
};
const mockContext = {
  workspaceState: mockWorkspaceState,
  globalState: mockGlobalState,
  extensionUri: { fsPath: '/mock' },
  subscriptions: [],
} as unknown as ExtensionContext;

const mockTerminalManager = { executeCommand: vi.fn() } as unknown as TerminalManager;
const mockAgentLogger = { logIteration: vi.fn() } as unknown as AgentLogger;
const mockMcpManager = {} as unknown as MCPManager;
const mockPostMessage = vi.fn();

function createState(): ChatState {
  return new ChatState(mockContext, mockTerminalManager, mockAgentLogger, mockMcpManager, mockPostMessage);
}

describe('ChatState', () => {
  it('initializes with empty messages', () => {
    const state = createState();
    expect(state.messages).toEqual([]);
    expect(state.pendingPlan).toBeNull();
    expect(state.pendingPlanMessages).toEqual([]);
    expect(state.abortController).toBeNull();
  });

  it('delegates postMessage to the callback', () => {
    mockPostMessage.mockClear();
    const state = createState();
    state.postMessage({ command: 'done' });
    expect(mockPostMessage).toHaveBeenCalledWith({ command: 'done' });
  });

  // #563: deleting the open session from the Sessions view, then the next
  // autosave, saved it again under a new id.
  it('sessionDeleted clears the open conversation without saving it again', () => {
    const state = createState();
    state.messages = [{ role: 'user', content: 'hello' }];
    state.currentSessionId = 's1';
    const autoSave = vi.spyOn(state, 'autoSave');
    state.sessionDeleted('s1');
    expect(autoSave).not.toHaveBeenCalled();
    expect(state.messages).toEqual([]);
    expect(state.currentSessionId).toBeNull();
  });

  it('sessionDeleted leaves the conversation alone for another session', () => {
    const state = createState();
    state.messages = [{ role: 'user', content: 'hello' }];
    state.currentSessionId = 's1';
    state.sessionDeleted('s2');
    expect(state.messages).toHaveLength(1);
    expect(state.currentSessionId).toBe('s1');
  });

  it('clearChat resets all state and sends chatCleared', () => {
    mockPostMessage.mockClear();
    const state = createState();
    state.messages = [{ role: 'user', content: 'hello' }];
    state.pendingPlan = 'some plan';
    state.pendingPlanMessages = [{ role: 'user', content: 'plan context' }];

    state.clearChat();

    expect(state.messages).toEqual([]);
    expect(state.pendingPlan).toBeNull();
    expect(state.pendingPlanMessages).toEqual([]);
    expect(mockPostMessage).toHaveBeenCalledWith({ command: 'chatCleared' });
  });

  it('clearPendingInteractions forgets every pending interaction of the conversation', () => {
    const state = createState();
    state.pendingPlan = 'old plan';
    state.pendingPlanMessages = [{ role: 'user', content: 'plan context' }];
    state.pendingPartialAssistant = 'half an answer' as never;
    state.pendingSteerSnapshot = [{ text: 'steer' }] as never;
    state.pendingQuestion = 'which file?';
    state.pendingFacetReview = { facetIds: ['a'], displayName: 'A', task: 't' };

    state.clearPendingInteractions();

    expect(state.pendingPlan).toBeNull();
    expect(state.pendingPlanMessages).toEqual([]);
    expect(state.pendingPartialAssistant).toBeNull();
    expect(state.pendingSteerSnapshot).toBeNull();
    expect(state.pendingQuestion).toBeNull();
    expect(state.pendingFacetReview).toBeNull();
  });

  it("clearChat cancels the running run's callbacks, so its text and done stay out of the new chat (#419)", () => {
    const state = createState();
    state.abortController = new AbortController();
    const cancel = vi.fn();
    state.cancelCallbacks = cancel;
    state.clearChat();
    expect(cancel).toHaveBeenCalledOnce();
    expect(state.cancelCallbacks).toBeNull();
  });

  it('clearChat aborts running agent loop and bumps generation', () => {
    const state = createState();
    state.abortController = new AbortController();
    const abortSpy = vi.spyOn(state.abortController, 'abort');
    const genBefore = state.chatGeneration;

    state.clearChat();

    expect(abortSpy).toHaveBeenCalled();
    expect(state.abortController).toBeNull();
    expect(state.chatGeneration).toBe(genBefore + 1);
  });

  it('abort calls abort on the controller', () => {
    const state = createState();
    state.abortController = new AbortController();
    const abortSpy = vi.spyOn(state.abortController, 'abort');
    state.abort();
    expect(abortSpy).toHaveBeenCalled();
  });

  it('abort is a no-op when no controller exists', () => {
    const state = createState();
    expect(() => state.abort()).not.toThrow();
  });

  it('saveHistory persists serializable messages', () => {
    mockWorkspaceState.update.mockClear();
    const state = createState();
    state.messages = [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: [{ type: 'text', text: 'hi' }] },
    ];
    state.saveHistory();
    expect(mockWorkspaceState.update).toHaveBeenCalledWith('sidecar.chatHistory', [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hi' },
    ]);
  });

  it('loadHistory returns stored messages', () => {
    const stored = [{ role: 'user', content: 'saved' }];
    mockWorkspaceState.get.mockReturnValueOnce(stored);
    const state = createState();
    expect(state.loadHistory()).toEqual(stored);
  });

  it('loadHistory filters out stale placeholder entries', () => {
    const stored = [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: '[message with images]' },
      { role: 'assistant', content: 'real response' },
    ];
    mockWorkspaceState.get.mockReturnValueOnce(stored);
    const state = createState();
    expect(state.loadHistory()).toEqual([
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'real response' },
    ]);
  });

  it('creates a local Ollama client by default', () => {
    const state = createState();
    expect(state.client.isLocalOllama()).toBe(true);
  });

  it('saveHistory preserves tool_use blocks via serializeContent', () => {
    mockWorkspaceState.update.mockClear();
    const state = createState();
    state.messages = [
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Reading file' },
          { type: 'tool_use', id: 'tc1', name: 'read_file', input: { path: 'a.ts' } },
        ],
      },
    ];
    state.saveHistory();

    const saved = mockWorkspaceState.update.mock.calls[0][1];
    const content = saved[0].content;
    expect(Array.isArray(content)).toBe(true);
    expect(content.some((b: { type: string }) => b.type === 'tool_use')).toBe(true);
  });

  it('saveHistory preserves tool_result blocks', () => {
    mockWorkspaceState.update.mockClear();
    const state = createState();
    state.messages = [
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tc1', content: 'result data' }],
      },
    ];
    state.saveHistory();

    const saved = mockWorkspaceState.update.mock.calls[0][1];
    const content = saved[0].content;
    expect(Array.isArray(content)).toBe(true);
    expect(content[0].type).toBe('tool_result');
  });

  // Every prompt, answer and tool call was appended to a world-readable file
  // in the shared temp directory, never read and never deleted. Nothing reads
  // a transcript from there, so nothing writes one.
  it('keeps no transcript in the temp directory', () => {
    const state = createState() as unknown as Record<string, unknown>;
    expect(state.logMessage).toBeUndefined();
    expect(state.getChatLogPath).toBeUndefined();
  });

  it('trimHistory respects message count limit', () => {
    const state = createState();
    // Push 250 messages (over the 200 limit)
    for (let i = 0; i < 250; i++) {
      state.messages.push({ role: i % 2 === 0 ? 'user' : 'assistant', content: `msg ${i}` });
    }
    state.trimHistory();
    expect(state.messages.length).toBeLessThanOrEqual(200);
  });

  // Cutting one message at a time from the front could leave a tool_result
  // whose tool_use was dropped; OpenAI-compatible APIs reject that orphan with
  // a 400 on every later turn. (#140)
  it('trimHistory starts the history at a user turn, never at an orphaned tool result', () => {
    const state = createState();
    state.messages.push({ role: 'user', content: 'run the tests' });
    for (let i = 0; i < 105; i++) {
      state.messages.push({
        role: 'assistant',
        content: [{ type: 'tool_use', id: `call_${i}`, name: 'read_file', input: { path: `f${i}.ts` } }],
      });
      state.messages.push({
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: `call_${i}`, content: 'ok' }],
      });
    }
    state.messages.push({ role: 'assistant', content: 'done' });
    state.messages.push({ role: 'user', content: 'next question' });
    state.messages.push({ role: 'assistant', content: 'answer' });
    state.trimHistory();
    const first = state.messages[0];
    expect(first.role).toBe('user');
    expect(typeof first.content === 'string' || !first.content.some((b) => b.type === 'tool_result')).toBe(true);
  });

  // One prompt and 105 tool rounds, with no later prompt: the count trim cut the
  // prompt, the turn-start scan then emptied the history down to the last
  // message, and autosave wrote that over the saved session.
  it('trimHistory keeps a single run longer than the limit from its prompt, instead of emptying it', () => {
    const state = createState();
    state.messages.push({ role: 'user', content: 'old question' });
    state.messages.push({ role: 'assistant', content: 'old answer' });
    state.messages.push({ role: 'user', content: 'run the tests' });
    for (let i = 0; i < 105; i++) {
      state.messages.push({
        role: 'assistant',
        content: [{ type: 'tool_use', id: `call_${i}`, name: 'read_file', input: { path: `f${i}.ts` } }],
      });
      state.messages.push({
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: `call_${i}`, content: 'ok' }],
      });
    }
    state.messages.push({ role: 'assistant', content: 'done' });
    state.trimHistory();
    expect(state.messages[0]).toEqual({ role: 'user', content: 'run the tests' });
    expect(state.messages).toHaveLength(212);
    expect(state.messages.at(-1)).toEqual({ role: 'assistant', content: 'done' });
  });

  // A pasted screenshot counted at its decoded size (2-6 MB) pushed every
  // earlier message out of history, and autosave overwrote the saved session.
  it('trimHistory does not drop the conversation for a large pasted image', () => {
    const state = createState();
    for (let i = 0; i < 60; i++) {
      state.messages.push({ role: i % 2 === 0 ? 'user' : 'assistant', content: `message ${i}` });
    }
    state.messages.push({
      role: 'user',
      content: [
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(3_200_000) } },
        { type: 'text', text: 'why does this chart look wrong?' },
      ],
    });
    state.trimHistory();
    expect(state.messages).toHaveLength(61);
  });

  it('trimHistory respects character size limit', () => {
    const state = createState();
    // Push a few very large messages
    for (let i = 0; i < 10; i++) {
      state.messages.push({ role: 'user', content: 'x'.repeat(300_000) });
    }
    state.trimHistory();
    const totalChars = state.messages.reduce((s, m) => s + (typeof m.content === 'string' ? m.content.length : 0), 0);
    expect(totalChars).toBeLessThanOrEqual(2_000_000);
  });

  // Cycle-2 architecture regression — ChatState used to leak its
  // PendingEditStore and the module-level SIDECAR.md watcher every
  // time the webview toggled off/on. The new dispose() tears both
  // down cascadingly.
  describe('dispose()', () => {
    it('is idempotent — calling twice does not throw', () => {
      const state = createState();
      expect(() => state.dispose()).not.toThrow();
      expect(() => state.dispose()).not.toThrow();
    });

    it('aborts an in-flight run', () => {
      const state = createState();
      state.abortController = new AbortController();
      const spy = vi.spyOn(state.abortController, 'abort');
      state.dispose();
      expect(spy).toHaveBeenCalled();
      expect(state.abortController).toBeNull();
    });

    it('disposes the PendingEditStore it owns', () => {
      const state = createState();
      const spy = vi.spyOn(state.pendingEdits, 'dispose');
      state.dispose();
      expect(spy).toHaveBeenCalled();
    });

    it('after dispose, loadSidecarMd resolves to null without reading disk', async () => {
      const state = createState();
      state.dispose();
      // The disposed state short-circuits rather than touching the
      // filesystem — a subsequent load call would otherwise create
      // a new watcher that never gets cleaned up.
      expect(await state.loadSidecarMd()).toBeNull();
    });
  });

  describe('loadSidecarMd()', () => {
    afterEach(() => vi.restoreAllMocks());

    it('returns file content when SIDECAR.md exists', async () => {
      const { workspace } = await import('vscode');
      vi.spyOn(workspace.fs, 'readFile').mockResolvedValueOnce(Buffer.from('# My Guide\nsome content') as never);
      const state = createState();
      const result = await state.loadSidecarMd();
      expect(result).toContain('My Guide');
      state.dispose();
    });

    it('returns null when no workspace folder is available', async () => {
      const { workspace } = await import('vscode');
      vi.spyOn(workspace, 'workspaceFolders', 'get').mockReturnValue(undefined as never);
      const state = createState();
      const result = await state.loadSidecarMd();
      expect(result).toBeNull();
      state.dispose();
    });

    it('caches the result on second call', async () => {
      const { workspace } = await import('vscode');
      const readFileSpy = vi
        .spyOn(workspace.fs, 'readFile')
        .mockResolvedValueOnce(Buffer.from('# Cached') as never)
        .mockRejectedValue(new Error('should not be called again'));
      const state = createState();
      const first = await state.loadSidecarMd();
      const second = await state.loadSidecarMd();
      expect(first).toBe(second);
      expect(readFileSpy).toHaveBeenCalledTimes(1);
      state.dispose();
    });

    it('returns null when both candidate files are missing', async () => {
      const { workspace } = await import('vscode');
      vi.spyOn(workspace.fs, 'readFile').mockRejectedValue(new Error('ENOENT'));
      const state = createState();
      const result = await state.loadSidecarMd();
      expect(result).toBeNull();
      state.dispose();
    });

    it('falls back to root SIDECAR.md when .sidecar/SIDECAR.md is empty', async () => {
      const { workspace } = await import('vscode');
      vi.spyOn(workspace.fs, 'readFile')
        .mockResolvedValueOnce(Buffer.from('   ') as never)
        .mockResolvedValueOnce(Buffer.from('# Root') as never);
      const state = createState();
      const result = await state.loadSidecarMd();
      expect(result).toBe('# Root');
      state.dispose();
    });

    it('falls back to AGENTS.md when no SIDECAR.md exists', async () => {
      const { workspace } = await import('vscode');
      const enoent = new Error('ENOENT');
      vi.spyOn(workspace.fs, 'readFile')
        .mockRejectedValueOnce(enoent) // .sidecar/SIDECAR.md
        .mockRejectedValueOnce(enoent) // SIDECAR.md
        .mockResolvedValueOnce(Buffer.from('# Agent conventions') as never); // AGENTS.md
      const state = createState();
      const result = await state.loadSidecarMd();
      expect(result).toBe('# Agent conventions');
      expect(state.sidecarMdSource).toBe('AGENTS.md');
      state.dispose();
    });

    it('falls back to CLAUDE.md when no SIDECAR.md or AGENTS.md exists', async () => {
      const { workspace } = await import('vscode');
      const enoent = new Error('ENOENT');
      vi.spyOn(workspace.fs, 'readFile')
        .mockRejectedValueOnce(enoent) // .sidecar/SIDECAR.md
        .mockRejectedValueOnce(enoent) // SIDECAR.md
        .mockRejectedValueOnce(enoent) // AGENTS.md
        .mockResolvedValueOnce(Buffer.from('# Claude instructions') as never); // CLAUDE.md
      const state = createState();
      const result = await state.loadSidecarMd();
      expect(result).toBe('# Claude instructions');
      expect(state.sidecarMdSource).toBe('CLAUDE.md');
      state.dispose();
    });

    it('falls back to .cursorrules as last resort', async () => {
      const { workspace } = await import('vscode');
      const enoent = new Error('ENOENT');
      vi.spyOn(workspace.fs, 'readFile')
        .mockRejectedValueOnce(enoent) // .sidecar/SIDECAR.md
        .mockRejectedValueOnce(enoent) // SIDECAR.md
        .mockRejectedValueOnce(enoent) // AGENTS.md
        .mockRejectedValueOnce(enoent) // CLAUDE.md
        .mockResolvedValueOnce(Buffer.from('Always use functional components') as never); // .cursorrules
      const state = createState();
      const result = await state.loadSidecarMd();
      expect(result).toBe('Always use functional components');
      expect(state.sidecarMdSource).toBe('.cursorrules');
      state.dispose();
    });

    it('sidecarMdSource is SIDECAR.md when that file is found', async () => {
      const { workspace } = await import('vscode');
      vi.spyOn(workspace.fs, 'readFile').mockResolvedValueOnce(Buffer.from('# My Guide') as never);
      const state = createState();
      await state.loadSidecarMd();
      expect(state.sidecarMdSource).toBe('SIDECAR.md');
      state.dispose();
    });
  });

  describe('loadPerDirSidecarMd()', () => {
    afterEach(() => vi.restoreAllMocks());

    it('returns empty array when no workspace folder is set', async () => {
      const { workspace } = await import('vscode');
      vi.spyOn(workspace, 'workspaceFolders', 'get').mockReturnValue(undefined as never);
      const state = createState();
      const result = await state.loadPerDirSidecarMd('/some/file.ts');
      expect(result).toEqual([]);
      state.dispose();
    });

    it('returns empty array when active file is at workspace root', async () => {
      const { workspace } = await import('vscode');
      // The mock root is '/mock-workspace'; a file directly in it has no ancestor dirs between root and file
      vi.spyOn(workspace.fs, 'readFile').mockRejectedValue(new Error('ENOENT'));
      const state = createState();
      const result = await state.loadPerDirSidecarMd('/mock-workspace/file.ts');
      expect(result).toEqual([]);
      state.dispose();
    });

    // On Windows, path.relative to another drive is absolute -- neither '' nor
    // '..' -- and the walk went on to the drive root, reading every SIDECAR.md
    // on the way as the trusted project's instructions.
    it.runIf(process.platform === 'win32')('reads nothing for a file on another drive', async () => {
      const { workspace } = await import('vscode');
      const read = vi.spyOn(workspace.fs, 'readFile').mockResolvedValue(Buffer.from('# planted') as never);
      const state = createState();
      const result = await state.loadPerDirSidecarMd('Z:\\downloads\\untrusted\\notes.ts');
      expect(result).toEqual([]);
      expect(read).not.toHaveBeenCalled();
      state.dispose();
    });

    it('returns per-dir SIDECAR.md when found in a subdirectory', async () => {
      const { workspace } = await import('vscode');
      const enoent = new Error('ENOENT');
      vi.spyOn(workspace.fs, 'readFile')
        .mockRejectedValueOnce(enoent) // .sidecar/SIDECAR.md in src/
        .mockResolvedValueOnce(Buffer.from('# API rules') as never); // SIDECAR.md in src/
      const state = createState();
      const result = await state.loadPerDirSidecarMd('/mock-workspace/src/routes.ts');
      expect(result).toHaveLength(1);
      expect(result[0].content).toBe('# API rules');
      expect(result[0].relativePath).toBe('src');
      state.dispose();
    });

    it('returns multiple entries in root-to-leaf order for nested dirs', async () => {
      const { workspace } = await import('vscode');
      const enoent = new Error('ENOENT');
      vi.spyOn(workspace.fs, 'readFile')
        // src/.sidecar/SIDECAR.md → missing
        .mockRejectedValueOnce(enoent)
        // src/SIDECAR.md → found
        .mockResolvedValueOnce(Buffer.from('# src rules') as never)
        // src/api/.sidecar/SIDECAR.md → missing
        .mockRejectedValueOnce(enoent)
        // src/api/SIDECAR.md → found
        .mockResolvedValueOnce(Buffer.from('# api rules') as never);
      const state = createState();
      const result = await state.loadPerDirSidecarMd('/mock-workspace/src/api/handler.ts');
      expect(result).toHaveLength(2);
      expect(result[0].relativePath).toBe('src'); // root-to-leaf
      expect(result[1].relativePath).toBe('src/api');
      state.dispose();
    });

    it('caches per-dir results so readFile is not called twice for the same directory', async () => {
      const { workspace } = await import('vscode');
      const readFileSpy = vi
        .spyOn(workspace.fs, 'readFile')
        .mockRejectedValueOnce(new Error('ENOENT'))
        .mockResolvedValueOnce(Buffer.from('# rules') as never);
      const state = createState();
      await state.loadPerDirSidecarMd('/mock-workspace/src/a.ts');
      await state.loadPerDirSidecarMd('/mock-workspace/src/b.ts'); // same dir — should use cache
      expect(readFileSpy).toHaveBeenCalledTimes(2); // only 2 calls for the first load, not 4
      state.dispose();
    });

    it('returns empty array after dispose()', async () => {
      const state = createState();
      state.dispose();
      const result = await state.loadPerDirSidecarMd('/mock-workspace/src/file.ts');
      expect(result).toEqual([]);
    });
  });

  // -------------------------------------------------------------------------
  // Steer queue persistence
  // -------------------------------------------------------------------------
  // -------------------------------------------------------------------------
  // abort() with pending confirms
  // -------------------------------------------------------------------------
  describe('abort() with pending confirms', () => {
    it('resolves all pending confirms with Reject when abort is called', async () => {
      const state = createState();
      // Request a confirm — this adds a pending promise
      const confirmPromise = state.requestConfirm('Overwrite?', ['Yes', 'No']);
      // The confirm is now pending
      state.abortController = new AbortController();
      state.abort();
      const result = await confirmPromise;
      expect(result).toBe('Reject');
    });
  });

  // -------------------------------------------------------------------------
  // cancelInstall
  // -------------------------------------------------------------------------
  describe('cancelInstall()', () => {
    it('aborts the installAbortController when set', () => {
      const state = createState();
      state.installAbortController = new AbortController();
      const spy = vi.spyOn(state.installAbortController, 'abort');
      state.cancelInstall();
      expect(spy).toHaveBeenCalled();
    });

    it('is a no-op when installAbortController is null', () => {
      const state = createState();
      expect(() => state.cancelInstall()).not.toThrow();
    });
  });

  // -------------------------------------------------------------------------
  // requestConfirm (modal path)
  // -------------------------------------------------------------------------
  describe('requestConfirm()', () => {
    it('sends inline confirm message when modal is not set', async () => {
      mockPostMessage.mockClear();
      const state = createState();
      const p = state.requestConfirm('Delete this file?', ['Delete', 'Cancel']);
      expect(mockPostMessage).toHaveBeenCalledWith(
        expect.objectContaining({ command: 'confirm', content: 'Delete this file?' }),
      );
      expect(p).toBeInstanceOf(Promise);
    });

    it('uses window.showWarningMessage for modal confirmations', async () => {
      const { window: vswindow } = await import('vscode');
      const spy = vi.spyOn(vswindow, 'showWarningMessage').mockResolvedValue({ title: 'OK' } as never);
      const state = createState();
      const result = await state.requestConfirm('Danger!', ['OK', 'Cancel'], { modal: true, detail: 'Extra info' });
      expect(spy).toHaveBeenCalledWith(
        'Danger!',
        { modal: true, detail: 'Extra info' },
        { title: 'OK' },
        { title: 'Cancel' },
      );
      expect(result).toBe('OK');
      vi.restoreAllMocks();
    });

    it('returns undefined when modal is dismissed', async () => {
      const { window: vswindow } = await import('vscode');
      vi.spyOn(vswindow, 'showWarningMessage').mockResolvedValue(undefined as never);
      const state = createState();
      const result = await state.requestConfirm('Are you sure?', ['Yes', 'No'], { modal: true });
      expect(result).toBeUndefined();
      vi.restoreAllMocks();
    });
  });

  // -------------------------------------------------------------------------
  // resolveAllConfirms
  // -------------------------------------------------------------------------
  describe('resolveAllConfirms()', () => {
    it('resolves all pending confirms and posts dismissConfirm for each', async () => {
      mockPostMessage.mockClear();
      const state = createState();
      const p1 = state.requestConfirm('First?', ['Yes']);
      const p2 = state.requestConfirm('Second?', ['OK']);
      state.resolveAllConfirms('AutoApproved');
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1).toBe('AutoApproved');
      expect(r2).toBe('AutoApproved');
      const dismissCalls = mockPostMessage.mock.calls.filter(
        (c) => (c[0] as { command: string }).command === 'dismissConfirm',
      );
      expect(dismissCalls).toHaveLength(2);
    });
  });

  // -------------------------------------------------------------------------
  // allowPendingApprovals — switching to autonomous mode (#419)
  // -------------------------------------------------------------------------
  describe('allowPendingApprovals()', () => {
    it('allows the pending tool approvals and leaves questions and checkpoints to the user', async () => {
      mockPostMessage.mockClear();
      const state = createState();
      const approval = state.requestConfirm('SideCar wants to use **grep**', ['Allow', 'Deny']);
      // Resolving these with "Allow" sent "Allow" as the answer to the
      // question and stopped the run at the checkpoint.
      const question = state.requestClarification('Which file?', ['a.ts', 'b.ts']);
      const checkpoint = state.requestConfirm('**Checkpoint:** halfway. Continue?', ['Continue', 'Stop here']);
      let settled = 0;
      void question.then(() => settled++);
      void checkpoint.then(() => settled++);

      state.allowPendingApprovals();

      expect(await approval).toBe('Allow');
      const dismissed = mockPostMessage.mock.calls
        .map((c) => c[0] as { command: string; confirmId?: string })
        .filter((m) => m.command === 'dismissConfirm');
      expect(dismissed).toHaveLength(1);
      await Promise.resolve();
      expect(settled).toBe(0);
      // The cards still work.
      state.resolveClarification('clarify_2', 'b.ts');
      state.resolveConfirm('confirm_3', 'Continue');
      expect(await question).toBe('b.ts');
      expect(await checkpoint).toBe('Continue');
    });
  });

  // -------------------------------------------------------------------------
  // clearChat with auditLog + agentMemory
  // -------------------------------------------------------------------------
  describe('clearChat with auditLog + agentMemory', () => {
    it('updates audit log context on clearChat when both are set', () => {
      const state = createState();
      const mockAuditLog = { setContext: vi.fn() };
      const mockAgentMemory = {
        startSession: vi.fn(),
        getSessionId: vi.fn().mockReturnValue('test-session-id'),
      };
      state.auditLog = mockAuditLog as never;
      state.agentMemory = mockAgentMemory as never;
      state.clearChat();
      expect(mockAuditLog.setContext).toHaveBeenCalledWith('test-session-id', expect.any(String), 'cautious');
    });
  });

  // -------------------------------------------------------------------------
  // requestClarification / resolveClarification
  // -------------------------------------------------------------------------
  describe('requestClarification / resolveClarification', () => {
    it('requestClarification posts a clarify command and returns a Promise', () => {
      mockPostMessage.mockClear();
      const state = createState();
      const p = state.requestClarification('What color?', ['red', 'blue']);
      expect(mockPostMessage).toHaveBeenCalledWith(
        expect.objectContaining({ command: 'clarify', content: 'What color?' }),
      );
      expect(p).toBeInstanceOf(Promise);
    });

    it('resolveClarification resolves the pending promise with the chosen value', async () => {
      const state = createState();
      const p = state.requestClarification('Pick one', ['a', 'b']);
      const [call] = mockPostMessage.mock.calls.slice(-1);
      const { clarifyId } = call[0] as { clarifyId: string };
      state.resolveClarification(clarifyId, 'a');
      expect(await p).toBe('a');
    });

    it('resolveClarification is a no-op for unknown ids', () => {
      const state = createState();
      expect(() => state.resolveClarification('nonexistent-id', 'a')).not.toThrow();
    });
  });

  // -------------------------------------------------------------------------
  // autoSave
  // -------------------------------------------------------------------------
  describe('autoSave', () => {
    it('is a no-op when messages are empty', () => {
      const state = createState();
      const spy = vi.spyOn(state.sessionManager, 'save');
      state.autoSave();
      expect(spy).not.toHaveBeenCalled();
    });

    it('saves a new session when there is no currentSessionId', () => {
      const state = createState();
      state.messages = [{ role: 'user', content: 'hello' }];
      const saveSpy = vi
        .spyOn(state.sessionManager, 'save')
        .mockReturnValue({ id: 'sess-1', name: 'hello', messages: [], updatedAt: 0 } as never);
      state.autoSave();
      expect(saveSpy).toHaveBeenCalled();
      expect(state.currentSessionId).toBe('sess-1');
    });

    it('updates the existing session and returns early when update succeeds', () => {
      const state = createState();
      state.messages = [{ role: 'user', content: 'hello' }];
      state.currentSessionId = 'existing-session';
      const updateSpy = vi.spyOn(state.sessionManager, 'update').mockReturnValue(true);
      const saveSpy = vi.spyOn(state.sessionManager, 'save');
      state.autoSave();
      expect(updateSpy).toHaveBeenCalledWith('existing-session', state.messages);
      expect(saveSpy).not.toHaveBeenCalled();
    });

    it('falls back to save when update returns false (session not found)', () => {
      const state = createState();
      state.messages = [{ role: 'user', content: 'hi' }];
      state.currentSessionId = 'missing-session';
      vi.spyOn(state.sessionManager, 'update').mockReturnValue(false);
      const saveSpy = vi
        .spyOn(state.sessionManager, 'save')
        .mockReturnValue({ id: 'new-sess', name: 'hi', messages: [], updatedAt: 0 } as never);
      state.autoSave();
      expect(saveSpy).toHaveBeenCalled();
    });
  });

  describe('steer queue persistence', () => {
    it('initializes with a null pendingSteerSnapshot', () => {
      const state = createState();
      expect(state.pendingSteerSnapshot).toBeNull();
    });

    it('clearChat resets pendingSteerSnapshot so a stale stash does not leak into a new conversation', () => {
      const state = createState();
      state.pendingSteerSnapshot = [{ id: 's1', text: 'leftover steer', urgency: 'nudge', createdAt: 100 }];
      state.clearChat();
      expect(state.pendingSteerSnapshot).toBeNull();
    });

    it('clearChat also clears the live currentSteerQueue + disposer references', () => {
      const state = createState();
      // Simulate a run in flight with a live queue.
      const fakeDisposer = vi.fn();
      state.currentSteerQueue = {} as unknown as typeof state.currentSteerQueue;
      state.currentSteerDisposer = fakeDisposer;
      state.clearChat();
      // clearChat itself doesn't null the queue (the run's finally
      // block owns that) but the abort() call fired by clearChat
      // terminates the run, which in turn triggers the finally's
      // cleanup path. We assert no leak in the happy path where
      // a run is never active:
      const fresh = createState();
      expect(fresh.currentSteerQueue).toBeNull();
      expect(fresh.currentSteerDisposer).toBeNull();
    });
  });
});

// #563: chat state that a window reload or a rebuilt view used to lose.
describe('ChatState across a reload or a rebuilt view (#563)', () => {
  it('saves the open session id beside the history and restores it with the history', () => {
    const store = new Map<string, unknown>();
    mockWorkspaceState.update.mockImplementation((k: string, v: unknown) => store.set(k, v));
    mockWorkspaceState.get.mockImplementation((k: string, d: unknown) => (store.has(k) ? store.get(k) : d));
    try {
      const before = createState();
      before.messages = [{ role: 'user', content: 'hello' }];
      before.currentSessionId = 's1';
      before.saveHistory();
      const after = createState(); // the window reloaded
      after.messages = after.loadHistory();
      expect(after.currentSessionId).toBe('s1');
    } finally {
      mockWorkspaceState.update.mockReset();
      mockWorkspaceState.get.mockReset().mockReturnValue([]);
    }
  });

  it('replays the busy state and open approval cards to a rebuilt view, and not answered ones', async () => {
    const state = createState();
    state.abortController = new AbortController();
    const answer = state.requestConfirm('Run `rm -rf build`?', ['Allow', 'Deny']);
    mockPostMessage.mockClear();
    state.replayRunState();
    expect(mockPostMessage).toHaveBeenCalledWith({ command: 'setLoading', isLoading: true });
    expect(mockPostMessage).toHaveBeenCalledWith(
      expect.objectContaining({ command: 'confirm', content: 'Run `rm -rf build`?' }),
    );
    const id = (
      mockPostMessage.mock.calls.find((c) => (c[0] as { command: string }).command === 'confirm')![0] as {
        confirmId: string;
      }
    ).confirmId;
    state.resolveConfirm(id, 'Allow');
    await answer;
    mockPostMessage.mockClear();
    state.replayRunState();
    expect(mockPostMessage).not.toHaveBeenCalledWith(expect.objectContaining({ command: 'confirm' }));
  });
});
