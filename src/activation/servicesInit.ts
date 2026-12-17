import * as fs from 'fs';
import * as path from 'path';
import { logger } from '../system/logger.js';
import { commands, window, workspace, ExtensionContext } from 'vscode';
import { getConfig } from '../config/settings.js';
import { SidecarDir } from '../config/sidecarDir.js';
import { WorkspaceIndex } from '../config/workspaceIndex.js';
import { SymbolIndexer } from '../config/symbolIndexer.js';
import { SkillLoader } from '../agent/skillLoader.js';
import { getProcessRegistry } from '../agent/processLifecycle.js';
import { spendTracker } from '../ollama/spendTracker.js';
import { setApiAuditDir } from '../agent/apiAuditLog.js';
import { setMcpAuditDir } from '../agent/mcpAuditLog.js';

const HOURLY_MS = 60 * 60 * 1000;
const DAILY_MS = 24 * HOURLY_MS;

export interface InitializedServices {
  /**
   * Undefined in a window with no folder open: there is no workspace to hold
   * a .sidecar/ directory. Consumers already treat a missing directory as
   * "no .sidecar"; an uninitialized object passed their check and then threw
   * from getPath(), which made activation fail in every empty window.
   */
  sidecarDir: SidecarDir | undefined;
  skillLoader: SkillLoader;
  workspaceIndex: WorkspaceIndex;
  symbolIndexer: SymbolIndexer;
}

/**
 * Initialize the core services: .sidecar/ directory, process registry, audit
 * buffer recovery, shadow sweep, spend tracker, skill loader, workspace index,
 * and symbol indexer.
 * Extracted from extension.ts to keep the entry point under 150 lines.
 */
export function initCoreServices(context: ExtensionContext): InitializedServices {
  const sidecarDir = new SidecarDir();
  if (workspace.workspaceFolders && workspace.workspaceFolders.length > 0) {
    sidecarDir.initialize().then(
      async (ok) => {
        if (!ok) return;
        logger.info('[SideCar] .sidecar/ directory ready');

        const processRegistry = getProcessRegistry();
        // The manifest names processes this extension KILLS on the next
        // activation, so it must live where only SideCar writes -- never in the
        // workspace, which a cloned repo controls.
        const storage = context.storageUri ?? context.globalStorageUri;
        await fs.promises.mkdir(storage.fsPath, { recursive: true });
        processRegistry.setManifestPath(path.join(storage.fsPath, 'pids.json'));
        await processRegistry.sweepOrphans().catch((err) => {
          logger.warn('[SideCar] Process orphan sweep failed:', err);
        });
        context.subscriptions.push(processRegistry);

        // Not awaited: the recovery notice is non-modal and waits for the
        // user's answer, which held up the shadow sweep and spend restore
        // until it was given. (#427)
        void initAuditBufferRecovery().catch((err) => logger.warn('[SideCar] Audit buffer recovery failed:', err));
        await restoreMutatedFiles();
        await initShadowSweep().catch((err) => logger.warn('[SideCar] Shadow sweep failed:', err));

        spendTracker.init(sidecarDir);
        await spendTracker
          .restoreFromDisk()
          .catch((err) => logger.warn('[SideCar] Spend tracker restore failed:', err));
      },
      (err) => logger.warn('[SideCar] .sidecar/ init failed:', err),
    );
  }

  // Load built-in + user + project skills (background, non-blocking)
  const skillLoader = new SkillLoader();
  skillLoader.setBuiltinPath(path.join(context.extensionPath, 'skills'));

  const runSkillSync = async (forcePull = false) => {
    try {
      await skillLoader.initialize();
      const skillCfg = getConfig();
      const { syncSkillRegistries } = await import('../agent/skillRegistrySync.js');
      const refs = await syncSkillRegistries({
        config: {
          skillsUserRegistry: skillCfg.skillsUserRegistry,
          skillsTeamRegistries: skillCfg.skillsTeamRegistries,
          skillsAutoPull: skillCfg.skillsAutoPull,
          skillsTrustedRegistries: skillCfg.skillsTrustedRegistries,
          skillsOffline: skillCfg.skillsOffline,
        },
        forcePull,
        trustPrompt: async (ref) => {
          const choice = await window.showInformationMessage(
            `SideCar: trust skill registry \`${ref.url}\`? ` +
              `Its skills will be available in your picker and can suggest tool calls to the agent ` +
              `(still bounded by your per-skill allowed-tools guardrails).`,
            { modal: true },
            'Trust this registry',
            'Skip',
          );
          return choice === 'Trust this registry';
        },
        log: (line) => logger.info(line),
      });
      if (refs.length > 0) {
        await skillLoader.loadRegistrySkills(refs);
      }
    } catch (err) {
      logger.warn('[SideCar] Skill loading failed:', err);
    }
  };

  void runSkillSync();

  // Register manual sync command
  context.subscriptions.push(
    commands.registerCommand('sidecar.skills.sync', async () => {
      await window.withProgress(
        { location: 15 /* Notification */, title: 'SideCar: Syncing skill registries…', cancellable: false },
        () => runSkillSync(true),
      );
      void window.showInformationMessage(`SideCar: Skill registries synced. ${skillLoader.count} skills loaded.`);
    }),
  );

  // Schedule background syncs for hourly / daily autoPull.
  // Restart the timer whenever the setting changes so it takes effect
  // without a window reload.
  let syncTimer: ReturnType<typeof setInterval> | null = null;
  const startSyncTimer = () => {
    if (syncTimer) clearInterval(syncTimer);
    syncTimer = null;
    const ap = getConfig().skillsAutoPull;
    if (ap === 'hourly' || ap === 'daily') {
      const ms = ap === 'hourly' ? HOURLY_MS : DAILY_MS;
      syncTimer = setInterval(() => void runSkillSync(), ms);
    }
  };
  startSyncTimer();
  context.subscriptions.push({
    dispose: () => {
      if (syncTimer) clearInterval(syncTimer);
    },
  });
  context.subscriptions.push(
    workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('sidecar.skills.autoPull')) startSyncTimer();
    }),
  );

  setApiAuditDir(sidecarDir);
  setMcpAuditDir(sidecarDir);

  const workspaceIndex = new WorkspaceIndex();
  workspaceIndex.setSidecarDir(sidecarDir);
  context.subscriptions.push(workspaceIndex);

  const symbolIndexer = new SymbolIndexer(sidecarDir);
  context.subscriptions.push(symbolIndexer);

  const hasFolder = !!workspace.workspaceFolders && workspace.workspaceFolders.length > 0;
  return { sidecarDir: hasFolder ? sidecarDir : undefined, skillLoader, workspaceIndex, symbolIndexer };
}

async function initAuditBufferRecovery(): Promise<void> {
  const { getDefaultAuditBuffer } = await import('../agent/audit/auditBuffer.js');
  const { createWorkspaceAuditBufferPersistence } = await import('../agent/audit/auditBufferPersistence.js');
  const persistence = createWorkspaceAuditBufferPersistence();
  const buf = getDefaultAuditBuffer();
  buf.setPersistence(persistence);

  let recovered: Awaited<ReturnType<typeof persistence.load>>;
  try {
    recovered = await persistence.load();
  } catch (err) {
    logger.warn('[SideCar] Audit buffer load failed:', err);
    return;
  }
  if (!recovered || (recovered.entries.length === 0 && recovered.commits.length === 0)) return;

  const nChanges = recovered.entries.length;
  const nCommits = recovered.commits.length;
  const commitSuffix = nCommits > 0 ? ` + ${nCommits} commit${nCommits === 1 ? '' : 's'}` : '';
  const choice = await window.showInformationMessage(
    `SideCar audit: ${nChanges} buffered change${nChanges === 1 ? '' : 's'}${commitSuffix} from your previous session. What would you like to do?`,
    { modal: false },
    'Review',
    'Discard',
  );
  if (choice === 'Discard') {
    await persistence.clear();
    return;
  }
  // Only an explicit Review restores: a dismissed or ignored notice leaves the
  // state on disk, to be asked about again next time.
  if (choice !== 'Review') return;
  buf.restore(recovered);
}

/** Put back a file that a crash or reload left holding a mutation-test mutant (#566). */
async function restoreMutatedFiles(): Promise<void> {
  const root = workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!root) return;
  try {
    const { restoreInterruptedMutations } = await import('../agent/mutation/mutationJournal.js');
    const restored = await restoreInterruptedMutations(root);
    if (restored.length === 0) return;
    void window.showWarningMessage(
      `SideCar: a mutation test was interrupted, so its test edits were still in ${restored.join(', ')}. The original content is back.`,
    );
  } catch (err) {
    logger.warn('[SideCar] Restoring mutation-tested files failed:', err);
  }
}

async function initShadowSweep(): Promise<void> {
  const cfg = getConfig();
  if (cfg.shadowWorkspaceSweepOnActivation === false) return;
  const root = workspace.workspaceFolders?.[0]?.uri.fsPath;
  if (!root) return;
  try {
    const { sweepStaleShadows, formatSweepResult } = await import('../agent/shadow/shadowSweep.js');
    const result = await sweepStaleShadows(root);
    const summary = formatSweepResult(result);
    if (summary) logger.warn(`[SideCar] ${summary}`);
  } catch (err) {
    logger.warn('[SideCar] Shadow sweep failed:', err);
  }
}
