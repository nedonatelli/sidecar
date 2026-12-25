/**
 * Webview message dispatch table, extracted from `ChatViewProvider`.
 *
 * `buildDispatchHandlers` returns a map of command → handler so the
 * provider's `dispatch()` method stays a one-liner. Accepting all
 * dependencies as explicit parameters (state, bgManager, globalState,
 * postMessage, setModel) makes every handler testable in isolation
 * without a real WebviewView or ExtensionContext.
 */

import { recordUserAuthoredText } from '../../agent/conversationSummarizer.js';
import { commands, env, Uri, window, workspace, ProgressLocation } from 'vscode';
import { getConfig } from '../../config/settings.js';
import { computeUnifiedDiff } from '../../agent/diff.js';
import type { BackgroundAgentManager } from '../../agent/backgroundAgent.js';
import type { ChatState } from '../chatState.js';
import type { WebviewMessage, ExtensionMessage } from '../chatWebview.js';
import type { ExtensionContext } from 'vscode';
import type { AgentCallbacks } from '../../agent/loop.js';
import {
  handleUserMessage,
  handleAttachFile,
  handleAttachActiveFile,
  handleDroppedPaths,
  handleSaveCodeBlock,
  handleCreateFile,
  handleRunCommand,
  handleMoveFile,
  handleUndoChanges,
  handleExportChat,
  handleGenerateCommit,
  handleRevertFile,
  handleAcceptAllChanges,
  handleDeleteMessage,
  handleEditMessage,
  handleRegenerateResponse,
  isPlanApproval,
  isPlanRejection,
  isUndoRequest,
  isCommitRequest,
  isShowDiffRequest,
  classifySmallTalk,
} from './chatHandlers.js';
import {
  classifyReviewFacets,
  isArchReviewAccept,
  isArchReviewDecline,
  runReviewLabel,
  ANSWER_INLINE_LABEL,
} from './messageUtils.js';
import { synthesizeFacetReviews } from '../../agent/facets/facetSynthesis.js';
import { handleRequestFileCompletion, revertEditPlanFile } from './fileHandlers.js';
import { handleGitHubCommand } from './githubHandlers.js';
import { handleInstallModel } from './modelHandlers.js';
import {
  handleExecutePlan,
  handleRevisePlan,
  handleBatch,
  handleSpec,
  handleGenerateDoc,
  handleResume,
  handleGenerateTests,
  handleScaffold,
  handleExplainToolDecision,
  handleInit,
  handleCompactContext,
  handleGuardsStatus,
} from './agentHandlers.js';
import {
  handleInsight,
  handleUsage,
  handleContext,
  handleLint,
  handleDeps,
  handleAudit,
  handleInsights,
  handleMcpStatus,
  handleListMemories,
  handleSearchMemories,
  handleToggleVerbose,
  handleSetThinkingLevel,
  handleGetSkillsForMenu,
} from './infoHandlers.js';
import {
  handleSaveSession,
  handleLoadSession,
  handleDeleteSession,
  handleListSessions,
  handleBranchSession,
  handleResearchCommand,
} from './sessionHandlers.js';
import { handleNotebookStart, handleNotebookExit } from './notebookHandlers.js';
import { chatStreamCallbacks } from '../chatStream.js';

export interface HandlerDeps {
  state: ChatState;
  bgManager: BackgroundAgentManager;
  globalState: ExtensionContext['globalState'];
  postMessage: (msg: ExtensionMessage) => void;
  /** Called by the `changeModel` handler — injected so callers can swap in a mock. */
  setModel: (model: string) => Promise<void>;
}

/** Whitelist of VS Code commands the webview's empty-state card may invoke. */
const ALLOWED_EXTENSION_COMMANDS = new Set([
  'sidecar.setApiKey',
  'sidecar.switchBackend',
  'sidecar.showSpend',
  'sidecar.discoverModels',
  'sidecar.clearChat',
  'sidecar.exportChat',
  'workbench.action.quickOpen',
]);

/**
 * Dispatch one or more read-only review specialists for a codebase review (O1
 * single-facet, O2 comprehensive multi-facet), streaming their output into the
 * chat panel and opening the synthesized review as a single markdown tab. Runs
 * inside a cancellable progress notification; the chat spinner is cleared via
 * `done` in `finally`.
 */
async function runFacetReview(state: ChatState, facetIds: string[], displayName: string, task: string): Promise<void> {
  if (!task.trim() || facetIds.length === 0) return;
  const { runFacetDispatchCommand, createDefaultFacetCommandUi } = await import('../../agent/facets/facetCommands.js');
  const { loadFacetRegistry } = await import('../../agent/facets/facetDiskLoader.js');
  const { createClient } = await import('../../ollama/factory.js');
  const cfg = getConfig();
  const workspaceRoot = workspace.workspaceFolders?.[0]?.uri.fsPath;
  // Enters the loading state before the first chunk; without it every chunk
  // was finalized as its own message (one bubble per token). See chatStream.ts.
  const callbacks: AgentCallbacks = chatStreamCallbacks((m) => state.postMessage(m));
  const controller = new AbortController();
  // On the chat state, so the panel's Stop reaches it and a message sent
  // mid-review is refused as busy rather than starting a second run that
  // streams into the same bubble (#563).
  state.abortController = controller;
  let outcome: Awaited<ReturnType<typeof runFacetDispatchCommand>> | undefined;
  try {
    outcome = await window.withProgress(
      { location: ProgressLocation.Notification, title: `SideCar: ${displayName}…`, cancellable: true },
      async (_progress, token) => {
        token.onCancellationRequested(() => controller.abort());
        return runFacetDispatchCommand({
          ui: createDefaultFacetCommandUi(),
          loadRegistry: () => loadFacetRegistry({ workspaceRoot, registryPaths: cfg.facetsRegistry }),
          createClient,
          callbacks,
          signal: controller.signal,
          agentOptions: state.mcpManager ? { mcpManager: state.mcpManager } : undefined,
          config: {
            enabled: cfg.facetsEnabled,
            maxConcurrent: cfg.facetsMaxConcurrent,
            rpcTimeoutMs: cfg.facetsRpcTimeoutMs,
          },
          preSelectedFacetIds: facetIds,
          preFilledTask: task,
          // Render the live facet-dispatch graphic (chip panel) instead of the
          // old inline ASCII status lines.
          onBatchProgress: (bp) =>
            state.postMessage({
              command: 'batchProgress',
              batchProgress: {
                kind: 'facets',
                task: bp.task,
                items: bp.items,
                doneCount: bp.done,
                totalCount: bp.total,
              },
            }),
        });
      },
    );
  } finally {
    state.postMessage({ command: 'done' });
    if (state.abortController === controller) state.abortController = null;
  }
  // Synthesize the read-only reviews into ONE markdown report (O2). For a
  // single reviewer this is the same single-review doc as before; for a
  // comprehensive review it's the merged, per-specialist-sectioned report.
  if (outcome?.mode === 'dispatched') {
    const report = synthesizeFacetReviews(
      outcome.task,
      outcome.batch.results.map((r) => ({
        facetId: r.facetId,
        output: r.output,
        success: r.success,
        hasDiff: !!r.sandbox.pendingDiff && r.sandbox.pendingDiff.length > 0,
      })),
    );
    if (report) {
      const doc = await workspace.openTextDocument({ content: report, language: 'markdown' });
      await window.showTextDocument(doc, { preview: false });
    }
  }
}

/**
 * Drop the pending plan and say so -- for a typed "no" and for the plan
 * card's Reject button alike. Left pending, a later "ok" ran the rejected
 * plan and any other prompt became revision feedback for it (#419).
 */
function rejectPendingPlan(state: ChatState): void {
  state.pendingPlan = null;
  state.pendingPlanMessages = [];
  state.postMessage({
    command: 'assistantMessage',
    content: '\n\nPlan rejected. What would you like to do instead?',
  });
  state.postMessage({ command: 'done' });
}

/**
 * Build the full command→handler dispatch map for the chat webview.
 * Every dependency comes through `HandlerDeps` so handlers can be
 * exercised in unit tests by injecting stubs.
 */
export function buildDispatchHandlers(
  deps: HandlerDeps,
): Record<string, (msg: WebviewMessage) => void | Promise<void>> {
  const { state, bgManager, postMessage, setModel } = deps;

  return {
    userMessage: async (msg) => {
      state.activeFileIncluded = msg.activeFileIncluded ?? false;
      if (msg.images && msg.images.length > 0) {
        await handleUserMessage(state, msg.text || '', { images: msg.images });
        return;
      }
      const text = msg.text || '';

      // A review-specialist offer is pending: interpret this reply as
      // accept/decline by intent (a clicked button sends the label text;
      // a typed "run it" / "run the security reviewer" also accepts).
      // Anything unrelated drops the offer and is handled normally.
      if (state.pendingFacetReview) {
        const { facetIds, displayName, task } = state.pendingFacetReview;
        if (isArchReviewAccept(text)) {
          state.pendingFacetReview = null;
          await runFacetReview(state, facetIds, displayName, task);
          return;
        }
        if (isArchReviewDecline(text)) {
          state.pendingFacetReview = null;
          await handleUserMessage(state, task);
          return;
        }
        state.pendingFacetReview = null;
      }

      // /branch [name] — fork current conversation into a new named thread.
      const branchMatch = text.match(/^\/branch(?:\s+(.+))?$/i);
      if (branchMatch) {
        await handleBranchSession(state, branchMatch[1]);
        return;
      }

      // /research [observe <note>] — quick research capture or project switcher.
      const researchMatch = text.match(/^\/research(?:\s+(.+))?$/is);
      if (researchMatch) {
        await handleResearchCommand(state, researchMatch[1]);
        return;
      }

      // /compact — manually trigger context compression.
      if (/^\/compact$/i.test(text)) {
        await handleCompactContext(state);
        return;
      }

      // /undo — revert last agent file changes.
      if (/^\/undo$/i.test(text)) {
        await handleUndoChanges(state);
        return;
      }

      // /guards — show active regression guards and built-in guard catalog.
      if (/^\/guards$/i.test(text)) {
        await handleGuardsStatus(state);
        return;
      }

      // Pure small talk never reaches the model: a bare "hi" sent llama3.2 on
      // a 10-iteration exploration run, and "thanks!" after a task made it
      // redo the previous edit (latch eval 0/3). A canned reply is instant,
      // free, and leaves nothing in the transcript for a weak model to latch
      // onto. Guarded on !pendingPlan so plan approval/rejection flow always
      // wins — "perfect!" while a plan is pending means "approve", not chat.
      if (!state.pendingPlan) {
        const smallTalk = classifySmallTalk(text);
        if (smallTalk) {
          const replies: Record<typeof smallTalk, string> = {
            greeting:
              "Hi! Tell me what you'd like to do — explain a file, make an edit, run tests, or ask anything about this codebase.",
            gratitude: 'Glad to help! Anything else you’d like me to do?',
            farewell: 'See you later — I’ll be right here when you need anything.',
          };
          state.postMessage({ command: 'assistantMessage', content: replies[smallTalk] });
          // The count tells the webview the "hi" bubble has no history entry,
          // so a later delete or edit there can't hit the next prompt (#419).
          state.postMessage({ command: 'done', messageCount: state.messages.length });
          return;
        }
      }

      if (state.pendingPlan) {
        if (isPlanApproval(text)) {
          await handleExecutePlan(state);
          return;
        }
        if (isPlanRejection(text)) {
          rejectPendingPlan(state);
          return;
        }
        await handleRevisePlan(state, text);
        return;
      }
      if (isUndoRequest(text)) {
        await handleUndoChanges(state);
        return;
      }
      if (isCommitRequest(text)) {
        await handleGenerateCommit(state);
        return;
      }
      if (isShowDiffRequest(text)) {
        if (state.changelog.hasChanges()) {
          const changes = await state.changelog.getChangeSummary();
          const summaryItems = changes
            .map((c) => ({
              filePath: c.filePath,
              diff: computeUnifiedDiff(c.filePath, c.original, c.current),
              isNew: c.original === null,
              isDeleted: c.current === null,
            }))
            .filter((item) => item.diff.length > 0);
          if (summaryItems.length > 0) {
            state.postMessage({ command: 'changeSummary', changeSummary: summaryItems });
            return;
          }
        }
        state.postMessage({ command: 'assistantMessage', content: 'No changes recorded in this session.' });
        state.postMessage({ command: 'done' });
        return;
      }
      // Codebase review/audit → offer the matching grounded review specialist
      // instead of answering inline (which tends toward ungrounded boilerplate).
      const reviewFacet = getConfig().facetsEnabled ? classifyReviewFacets(text) : null;
      if (reviewFacet) {
        state.pendingFacetReview = { facetIds: reviewFacet.facetIds, displayName: reviewFacet.displayName, task: text };
        const plural = reviewFacet.facetIds.length > 1;
        state.postMessage({
          command: 'assistantMessage',
          content:
            `This looks like a codebase review. I can run the **${reviewFacet.displayName}** ` +
            `${plural ? 'specialists' : 'specialist'} — ${plural ? 'read-only passes' : 'a read-only pass'} that ` +
            'read the relevant modules and cite `file:symbol` evidence for every point, rather than answering from ' +
            `memory${plural ? ', merged into one report' : ''}. Reply **run it** (or click below), or say ` +
            '**answer inline** for a quick take.',
        });
        state.postMessage({
          command: 'suggestNextSteps',
          suggestions: [runReviewLabel(reviewFacet.displayName), ANSWER_INLINE_LABEL],
        });
        state.postMessage({ command: 'done' });
        return;
      }

      await handleUserMessage(state, text);
    },

    abort: () => state.abort(),

    cancelEditPlanFile: (msg) => {
      if (!msg.filePath) return;
      state.editCancelFns?.get(msg.filePath)?.();
    },

    rejectEditPlanFile: async (msg) => {
      if (!msg.filePath || !msg.op) return;
      const refusal = await revertEditPlanFile(msg.filePath, msg.op, state.changelog);
      if (refusal) state.postMessage({ command: 'error', content: refusal });
    },

    changeModel: async (msg) => {
      await setModel(msg.model || 'llama3');
    },

    changeAgentMode: async (msg) => {
      if (!msg.agentMode) return;
      const BUILT_IN_MODES = new Set(['cautious', 'autonomous', 'manual', 'plan', 'review', 'audit']);
      const modeConfig = getConfig();
      const validMode =
        BUILT_IN_MODES.has(msg.agentMode) || modeConfig.customModes.some((m) => m.name === msg.agentMode);
      if (!validMode) return;
      // Global is the user's choice everywhere; a workspace value would still
      // win where one is set, so the UI showed one mode while runs used
      // another (autonomous, say). Update the workspace value too when there is one.
      await import('vscode').then(async ({ workspace, ConfigurationTarget }) => {
        const cfg = workspace.getConfiguration('sidecar');
        await cfg.update('agentMode', msg.agentMode, ConfigurationTarget.Global);
        const inspected = cfg.inspect<string>('agentMode');
        if (inspected?.workspaceValue !== undefined) {
          await cfg.update('agentMode', msg.agentMode, ConfigurationTarget.Workspace);
        }
        if (inspected?.workspaceFolderValue !== undefined) {
          for (const folder of workspace.workspaceFolders ?? []) {
            const folderCfg = workspace.getConfiguration('sidecar', folder.uri);
            if (folderCfg.inspect('agentMode')?.workspaceFolderValue !== undefined) {
              await folderCfg.update('agentMode', msg.agentMode, ConfigurationTarget.WorkspaceFolder);
            }
          }
        }
      });
      postMessage({
        command: 'setAgentMode',
        agentMode: msg.agentMode,
        customModes: modeConfig.customModes.map((m) => ({ name: m.name, description: m.description })),
      });
      if (msg.agentMode === 'autonomous') {
        state.allowPendingApprovals();
      }
    },

    confirmResponse: (msg) => state.resolveConfirm(msg.confirmId || '', msg.confirmed ? msg.text : undefined),
    clarifyResponse: (msg) => state.resolveClarification(msg.confirmId || '', msg.text),
    installModel: (msg) => handleInstallModel(state, msg.model || ''),
    cancelInstall: () => state.cancelInstall(),
    attachFile: () => handleAttachFile(state),
    attachActiveFile: () => handleAttachActiveFile(state),
    droppedPaths: (msg) => handleDroppedPaths(state, msg.paths || []),
    saveCodeBlock: (msg) => handleSaveCodeBlock(msg.code || '', msg.language),
    createFile: (msg) => handleCreateFile(state, msg.code || '', msg.filePath || ''),

    runCommand: async (msg) => {
      const output = await handleRunCommand(state, msg.text || '');
      if (output !== null) {
        postMessage({ command: 'commandResult', content: output });
      }
    },

    moveFile: (msg) => handleMoveFile(state, msg.sourcePath || '', msg.destPath || ''),
    github: (msg) => handleGitHubCommand(state, msg),
    newChat: () => state.clearChat(),
    exportChat: () => handleExportChat(state),
    executePlan: () => handleExecutePlan(state),
    revisePlan: (msg) => handleRevisePlan(state, msg.text || ''),
    rejectPlan: () => {
      if (state.pendingPlan) rejectPendingPlan(state);
    },
    batch: (msg) => handleBatch(state, msg.text || ''),
    sandboxTask: async (msg) => {
      const task = (msg.text || '').trim();
      if (!task) return;
      state.forceShadowNextRun = true;
      await handleUserMessage(state, task);
    },
    saveSession: (msg) => handleSaveSession(state, msg.text || 'Untitled'),
    loadSession: (msg) => handleLoadSession(state, msg.text || ''),
    deleteSession: (msg) => handleDeleteSession(state, msg.text || ''),
    listSessions: () => handleListSessions(state),
    insight: () => handleInsight(state),
    spec: (msg) => handleSpec(state, msg.text || ''),
    generateDoc: () => handleGenerateDoc(state),

    openExternal: async (msg) => {
      if (!msg.url) return;
      const parsed = Uri.parse(msg.url);
      if (parsed.scheme !== 'https' && parsed.scheme !== 'http') return;
      // Restrict to known-safe domains to prevent prompt-injection redirects.
      const cfg = getConfig();
      const hostname = parsed.authority.replace(/:\d+$/, '').toLowerCase();
      const SAFE_DOMAINS = [
        'github.com',
        'marketplace.visualstudio.com',
        'ollama.com',
        'anthropic.com',
        'platform.claude.com',
        'openai.com',
        'platform.openai.com',
        'openrouter.ai',
        'groq.com',
        'fireworks.ai',
        'huggingface.co',
        'zotero.org',
        'api.zotero.org',
        'aistudio.google.com',
      ];
      const outboundAllowlist: string[] = cfg.outboundAllowlist ?? [];
      const allAllowed = [...SAFE_DOMAINS, ...outboundAllowlist];
      const allowed = allAllowed.some((d) => hostname === d || hostname.endsWith('.' + d));
      // A link in a model's reply is the model's choice of destination, so any
      // other host is opened only once the user has seen the whole URL.
      if (!allowed) {
        const pick = await state.requestConfirm(`Open a link to ${hostname}?`, ['Open'], {
          modal: true,
          detail: msg.url,
        });
        if (pick !== 'Open') return;
      }
      env.openExternal(parsed);
    },

    openSettings: async () => {
      await commands.executeCommand('workbench.action.openSettings', 'sidecar');
    },

    switchBackend: async (msg) => {
      await commands.executeCommand('sidecar.switchBackend', msg.profileId);
    },

    deleteModel: async (msg) => {
      if (msg.model) {
        const { handleDeleteModel } = await import('./modelHandlers.js');
        await handleDeleteModel(state, msg.model);
      }
    },

    reviewChanges: async () => {
      await commands.executeCommand('sidecar.reviewChanges');
    },
    prSummary: async () => {
      await commands.executeCommand('sidecar.summarizePR');
    },
    createDraftPR: async () => {
      await commands.executeCommand('sidecar.pr.create');
    },
    analyzeCi: async () => {
      await commands.executeCommand('sidecar.ci.analyze');
    },
    reviewPrComments: async () => {
      await commands.executeCommand('sidecar.pr.reviewComments');
    },
    respondPrComments: async () => {
      await commands.executeCommand('sidecar.pr.respond');
    },
    markPrReady: async () => {
      await commands.executeCommand('sidecar.pr.markReady');
    },
    checkPrCi: async () => {
      await commands.executeCommand('sidecar.pr.checkCi');
    },
    commitMessage: async () => {
      await commands.executeCommand('sidecar.generateCommitMessage');
    },

    listMemories: () => handleListMemories(state),
    searchMemories: (msg) => handleSearchMemories(state, msg.text || ''),

    scanStaged: async () => {
      await commands.executeCommand('sidecar.scanStaged');
    },

    usage: () => handleUsage(state),
    resume: () => handleResume(state),
    context: () => handleContext(state),
    generateTests: () => handleGenerateTests(state),
    lint: (msg) => handleLint(state, msg.text),
    deps: () => handleDeps(state),
    scaffold: (msg) => handleScaffold(state, msg.text || ''),
    audit: (msg) => handleAudit(state, msg.text || ''),
    insights: () => handleInsights(state),
    explainToolDecision: (msg) => handleExplainToolDecision(state, msg.toolCallId || ''),
    mcpStatus: () => handleMcpStatus(state),
    initProject: () => handleInit(state),

    bgStart: (msg) => {
      const task = msg.text?.trim();
      if (task) {
        const id = bgManager.start(task);
        postMessage({ command: 'assistantMessage', content: `Background agent **${id}** started: "${task}"` });
        postMessage({ command: 'done' });
      }
    },

    arenaStart: async (msg) => {
      const { commands } = await import('vscode');
      await commands.executeCommand('sidecar.arena.open', {
        models: msg.models && msg.models.length >= 2 ? msg.models : undefined,
      });
    },

    arenaAgentStart: async (msg) => {
      const task = msg.text?.trim();
      if (!task) return;
      const { commands } = await import('vscode');
      await commands.executeCommand('sidecar.arena.agent', { task });
    },

    forkStart: async (msg) => {
      const task = msg.text?.trim();
      if (!task) return;
      const { runForkDispatchCommand, createDefaultForkCommandUi } = await import('../../agent/fork/forkCommands.js');
      const { createDefaultForkReviewUi, getWorkspaceMainRoot } = await import('../../agent/fork/forkReview.js');
      const { getConfig: cfg } = await import('../../config/settings.js');
      const { createClient } = await import('../../ollama/factory.js');
      const config = cfg();
      const mainRoot = getWorkspaceMainRoot();
      // Cancellable, as facets are: the fork used a fresh AbortController that
      // nothing could abort (#566).
      const controller = new AbortController();
      await window.withProgress(
        { location: ProgressLocation.Notification, title: 'SideCar: running forks…', cancellable: true },
        async (_progress, token) => {
          token.onCancellationRequested(() => controller.abort());
          await runForkDispatchCommand({
            signal: controller.signal,
            ui: createDefaultForkCommandUi(),
            createClient,
            agentOptions: { mcpManager: state.mcpManager },
            config: {
              enabled: config.forkEnabled,
              defaultCount: config.forkDefaultCount,
              maxConcurrent: config.forkMaxConcurrent,
            },
            preFilledTask: task,
            reviewDeps: mainRoot ? { ui: createDefaultForkReviewUi(), mainRoot } : undefined,
            onBatchProgress: (batchState) =>
              postMessage({
                command: 'batchProgress',
                batchProgress: {
                  kind: 'forks',
                  task: batchState.task,
                  items: batchState.items,
                  doneCount: batchState.done,
                  totalCount: batchState.total,
                },
              }),
          });
        },
      );
    },

    bgStop: (msg) => {
      bgManager.stop(msg.text || '');
    },

    notebookStart: () => handleNotebookStart(state),
    notebookExit: () => handleNotebookExit(state),
    generateCommit: () => handleGenerateCommit(state),
    revertFile: (msg) => handleRevertFile(state, msg.filePath || ''),
    acceptAllChanges: (msg) => handleAcceptAllChanges(state, msg.filePaths),
    deleteMessage: (msg) => handleDeleteMessage(state, msg.index ?? -1),
    editMessage: (msg) => handleEditMessage(state, msg.index ?? -1, msg.text ?? ''),
    toggleVerbose: () => handleToggleVerbose(state),
    setThinkingLevel: (msg) =>
      handleSetThinkingLevel(state, typeof msg.thinkingLevel === 'string' ? msg.thinkingLevel : 'default'),
    compactContext: () => handleCompactContext(state),
    getSkillsForMenu: () => handleGetSkillsForMenu(state),
    openSkillPicker: async (msg) => {
      if (!state.skillLoader) return;
      const { openSkillPicker } = await import('../../commands/skillPicker.js');
      const result = await openSkillPicker(state.skillLoader, { mode: msg.stackMode ? 'stack' : 'replace' });
      if (result) {
        // Sanitize skill IDs before injecting into chat input — registry-sourced
        // IDs are validated at load time but we guard again at inject time.
        const safeIds = result.skills.map((s) => s.id.replace(/[^a-zA-Z0-9_-]/g, ''));
        const text = safeIds
          .filter(Boolean)
          .map((id) => `/${id}`)
          .join(' ');
        if (text) postMessage({ command: 'injectPrompt', content: text });
      }
    },

    showSystemPrompt: () =>
      import('./chatHandlers.js').then(({ handleShowSystemPrompt }) => handleShowSystemPrompt(state)),
    reconnect: () => import('./chatHandlers.js').then(({ handleReconnect }) => handleReconnect(state)),
    refreshModels: () => import('./modelHandlers.js').then(({ loadModels }) => loadModels(state)),
    restartOllama: () => import('./chatHandlers.js').then(({ handleRestartOllama }) => handleRestartOllama(state)),

    executeExtensionCommand: async (msg) => {
      const commandId = msg.commandId;
      const args = msg.args ?? [];
      if (!commandId || !ALLOWED_EXTENSION_COMMANDS.has(commandId)) {
        state.postMessage({
          command: 'error',
          content: `Refused to execute command from webview: ${commandId ?? '(missing)'}`,
        });
        return;
      }
      await commands.executeCommand(commandId, ...args);
    },

    steerEnqueue: (msg) => {
      const queue = state.currentSteerQueue;
      if (!queue) return;
      const trimmed = (msg.text || '').trim();
      if (!trimmed) return;
      try {
        recordUserAuthoredText(trimmed);
        queue.enqueue(trimmed, msg.steerUrgency ?? 'nudge');
      } catch (err) {
        const text = err instanceof Error ? err.message : String(err);
        state.postMessage({ command: 'notice', content: `Steer rejected: ${text}` });
      }
    },

    steerCancel: (msg) => {
      state.currentSteerQueue?.cancel(msg.steerId || '');
    },

    steerEdit: (msg) => {
      if (!(msg.text || '').trim()) return;
      try {
        state.currentSteerQueue?.edit(msg.steerId || '', msg.text || '');
      } catch (err) {
        const text = err instanceof Error ? err.message : String(err);
        state.postMessage({ command: 'notice', content: `Steer edit rejected: ${text}` });
      }
    },

    stopAutoMode: () => void commands.executeCommand('sidecar.stopAutoMode'),

    requestFileCompletion: () => handleRequestFileCompletion(state),

    regenerateResponse: () => handleRegenerateResponse(state),

    regenSection: async (msg) => {
      const { handleRegenSection } = await import('./chatHandlers.js');
      await handleRegenSection(state, msg.selectedText || '', msg.instruction || '', msg.msgIndex ?? -1);
    },

    // Primary path: webview recorded audio and decoded to PCM Float32 in-browser.
    voiceAudio: async (msg) => {
      const { handleVoiceAudio } = await import('./voiceHandlers.js');
      await handleVoiceAudio(msg, state.postMessage);
    },

    // Fallback path: getUserMedia was blocked in the webview; opens an
    // external browser recording page served by a local HTTP server.
    startVoice: async () => {
      const { handleStartVoice } = await import('./voiceHandlers.js');
      await handleStartVoice(state.postMessage);
    },
  };
}
