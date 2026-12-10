import { commands, ExtensionContext, workspace } from 'vscode';
import { logger } from './system/logger.js';
import { watchEventLoopStalls } from './system/eventLoopStalls.js';
import * as path from 'path';
import { ChatViewProvider } from './webview/chatView.js';
import { registerAutoModeCommands } from './commands/autoModeCommands.js';
import { getConfig, initSecrets, initConfigWatcher } from './config/settings.js';
import { createClient } from './ollama/factory.js';
import { registerBackendCommands } from './commands/backendCommands.js';
import { registerPrAndReviewCommands } from './commands/prAndReviewCommands.js';
import { registerSettingsCommands } from './commands/settingsCommands.js';
import { registerAgentCommands } from './commands/agentCommands.js';
import { runSkillPickerCommand } from './commands/skillPicker.js';
import { runSkillPublishCommand } from './commands/skillPublish.js';
import { registerStatusBar } from './ui/statusBar.js';
import { registerSidecarParticipant } from './chat/sidecarParticipant.js';
import { registerLmTools } from './chat/lmTools.js';
import { registerDelegateTool } from './chat/delegateTool.js';
import { dispose as disposeDiagnostics } from './agent/sidecarDiagnostics.js';
import { setGrammarsPath } from './parsing/registry.js';
import { configureDuckDbEngine } from './db/duckdbEngine.js';
import { connectionManager } from './db/connectionManager.js';
import { disposeShellSession, disposeAgentTerminalExecutor } from './agent/tools.js';
import { disposeAllShellSessions } from './terminal/shellSession.js';
import { initBaseServices } from './activation/baseSetup.js';
import { initWorkspaceIndex } from './activation/workspaceIndexer.js';
import { initCoreServices } from './activation/servicesInit.js';
import { initMcpSetup } from './activation/mcpSetup.js';
import { initWarmup } from './activation/warmup.js';
import { registerEditorFeatures } from './activation/editorFeatures.js';
import { setupChatView } from './activation/chatViewSetup.js';
import { registerArenaCommands } from './activation/arenaSetup.js';
import { registerDepsFeature } from './activation/depsSetup.js';
import { initExecutiveFunctionSetup } from './activation/executiveFunctionSetup.js';
import { initResearchSetup } from './activation/researchSetup.js';
import { initMcpServer } from './activation/mcpServerSetup.js';
import { createSdkApi } from './sdk/api.js';
import { combinePolicies, loadRepoPolicy, setActivePolicy } from './agent/policy/policyLoader.js';
import { registerHandoffCommands } from './commands/handoffCommands.js';
import { initAuditDecorations } from './activation/auditDecorationsSetup.js';
import { initAgentModDecoration } from './activation/agentModDecorationSetup.js';
import { initCodeLens } from './activation/codeLensSetup.js';
import { initMemorySetup } from './activation/memorySetup.js';
import { initWhatsNew } from './activation/whatsNewSetup.js';
import { registerTestModelCommand } from './commands/testModelCommand.js';
import { registerEvalView } from './views/evalView.js';

let chatProvider: ChatViewProvider | undefined;

export function activate(context: ExtensionContext) {
  logger.info('SideCar extension activating...');
  // Startup work shares one thread; a stall here otherwise shows only as a gap in the log (#396).
  const activationStalls = watchEventLoopStalls('activation');
  context.subscriptions.push({ dispose: () => activationStalls.stop('deactivated') });

  // Set grammars path for tree-sitter (lazy-loaded on first parse)
  const grammarsPath = path.join(context.extensionPath, 'grammars');
  setGrammarsPath(grammarsPath);

  // Register config-cache invalidation listener (disposable, tied to extension lifetime).
  initConfigWatcher(context);

  // Initialize SecretStorage and migrate any plaintext API keys.
  // Fire-and-forget: subsequent getConfig() calls pick up the cached secrets.
  initSecrets(context).catch((err) => {
    logger.warn('[SideCar] Failed to initialize secrets:', err);
  });

  // DuckDB is opt-in: its engine is installed into SideCar's storage on request.
  configureDuckDbEngine({
    engineDir: path.join(context.globalStorageUri.fsPath, 'duckdb-engine'),
    configuredPath: () => getConfig().databaseDuckDbPath || undefined,
  });

  // Repo-level policy from .sidecar/policy.json in every workspace root
  // (restrictions-only, non-fatal). Reloaded when a policy file changes or a
  // root is added or removed: it used to be read once at activation, so a
  // policy pulled mid-session was not enforced until a window reload (#580).
  const reloadPolicy = (): void => {
    const roots = workspace.workspaceFolders ?? [];
    Promise.all(roots.map((folder) => loadRepoPolicy(folder.uri.fsPath)))
      .then((policies) => setActivePolicy(combinePolicies(policies)))
      .catch(() => {});
  };
  reloadPolicy();
  const policyWatcher = workspace.createFileSystemWatcher('**/.sidecar/policy.json');
  context.subscriptions.push(
    policyWatcher,
    policyWatcher.onDidChange(reloadPolicy),
    policyWatcher.onDidCreate(reloadPolicy),
    policyWatcher.onDidDelete(reloadPolicy),
    workspace.onDidChangeWorkspaceFolders(reloadPolicy),
  );

  // Read config once upfront for status bar display
  const config = getConfig();

  const { terminalManager, proposedContentProvider, agentLogger, mcpManager } = initBaseServices(context, config);

  initMcpSetup(context, mcpManager);

  const { sidecarDir, skillLoader, workspaceIndex, symbolIndexer } = initCoreServices(context);
  initWarmup(config);

  const agentModDecorationManager = initAgentModDecoration(context);
  if (config.codeLensEnabled) {
    initCodeLens(context, () => chatProvider);
  }

  const { chatProvider: cp, pkiProvider } = setupChatView(context, {
    terminalManager,
    proposedContentProvider,
    agentLogger,
    mcpManager,
    workspaceIndex,
    sidecarDir,
    skillLoader,
    agentModDecorationManager,
  });
  chatProvider = cp;

  initWorkspaceIndex(context, workspaceIndex, symbolIndexer, sidecarDir, config, pkiProvider, (phase, detail) => {
    logger.info(`[SideCar] Indexing status: ${phase}${detail ? ` (${detail})` : ''}`);
    if (phase === 'ready') activationStalls.stop('indexing ready');
    chatProvider?.setIndexingStatus(phase, detail);
  });

  registerSettingsCommands(context, {
    getChatProvider: () => chatProvider,
    getSkillLoader: () => skillLoader,
  });

  registerPrAndReviewCommands(context, {
    createClient,
    getChatProvider: () => chatProvider,
  });

  registerEditorFeatures(context, config, {
    getChatProvider: () => chatProvider,
    createClient,
    agentLogger,
    mcpManager,
    symbolIndexer,
    proposedContentProvider,
  });

  const autoModeStatusBar = registerAutoModeCommands(context, {
    createClient,
    getMcpManager: () => mcpManager,
    getAgentLogger: () => agentLogger,
    getSidecarDir: () => sidecarDir,
    getChatProvider: () => chatProvider,
  });
  context.subscriptions.push(autoModeStatusBar);

  registerStatusBar(context, { getChatProvider: () => chatProvider });
  context.subscriptions.push(disposeDiagnostics());
  registerAgentCommands(context, context.extension.id, {
    createClient,
    getChatProvider: () => chatProvider,
    mcpManager,
  });
  registerHandoffCommands(context, { getChatProvider: () => chatProvider });
  registerBackendCommands(context, () => chatProvider!.client);
  registerSidecarParticipant(context, () => chatProvider!.client, mcpManager);
  registerLmTools(context);
  registerDelegateTool(context, () => chatProvider!.client, mcpManager);
  registerArenaCommands(context, createClient, sidecarDir, mcpManager);
  registerDepsFeature(context);
  initExecutiveFunctionSetup(context, sidecarDir, () => chatProvider);
  initResearchSetup(context, sidecarDir);
  void initMcpServer(context);
  initAuditDecorations(context);
  initMemorySetup(context);
  initWhatsNew(context);
  const evalProvider = registerEvalView(context);
  registerTestModelCommand(context, () => evalProvider);

  // Skills Picker + Publish commands
  context.subscriptions.push(
    commands.registerCommand('sidecar.skills.pick', () =>
      runSkillPickerCommand(skillLoader, (text) => chatProvider?.injectPrompt(text)),
    ),
    commands.registerCommand('sidecar.skills.publish', () => runSkillPublishCommand(skillLoader)),
  );

  // First-install auto-open. Gated behind a globalState flag so
  // existing users and every subsequent launch skip it. Fires after a
  // short delay so it doesn't compete with VS Code's own Welcome page
  // during workbench startup — that race has been known to leave the
  // walkthrough stuck behind a blank Welcome tab.
  const WALKTHROUGH_SEEN_KEY = 'sidecar.walkthroughSeen';
  if (!context.globalState.get<boolean>(WALKTHROUGH_SEEN_KEY, false)) {
    setTimeout(() => {
      commands.executeCommand(
        'workbench.action.openWalkthrough',
        `${context.extension.id}#sidecar.gettingStarted`,
        false,
      );
      void context.globalState.update(WALKTHROUGH_SEEN_KEY, true);
    }, 1500);
  }

  logger.info('SideCar extension activated');

  // Return the public SDK API so third-party extensions can register tools
  // and hooks via `vscode.extensions.getExtension('nedonatelli.sidecar')?.exports`.
  const pkg = context.extension?.packageJSON as { version?: string } | undefined;
  return createSdkApi(context, pkg?.version ?? '0.0.0');
}

export function deactivate(): Promise<void> {
  chatProvider?.autoSave();
  chatProvider?.abort();
  disposeShellSession();
  // Background-agent and shadow-run shells too: their own dispose waits for the
  // aborted run to unwind, which the host may not live to see (#245).
  disposeAllShellSessions();
  disposeAgentTerminalExecutor();
  // Close database connections: an open SQLite/DuckDB file stays locked on
  // Windows, and network sessions stay open on the server (#424). VS Code
  // waits for the returned promise.
  return connectionManager.disconnectAll().catch((err) => {
    logger.warn(`Closing database connections failed: ${String(err)}`);
  });
}
