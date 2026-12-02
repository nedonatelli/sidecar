import {
  type Disposable,
  type ExtensionContext,
  type TreeDataProvider,
  type TreeItem,
  TreeItemCollapsibleState,
  EventEmitter,
  type Event,
  window,
  ThemeIcon,
  commands,
} from 'vscode';
import { PinnedMemoryStore, type PinnedEntry } from '../agent/memory/pinnedMemory.js';
import { getWorkspaceRoot } from '../config/workspace.js';
import * as path from 'path';
import * as fs from 'fs/promises';
import { isSensitiveFile, realWorkspaceRelative } from '../agent/tools/shared.js';

const VIEW_ID = 'sidecar.pinnedMemory';

/**
 * Why `filePath` may not be pinned, or null when it may. A pin's content is
 * saved in `.sidecar/pins.json`, which is committed with the project, and is
 * added to every system prompt. So only workspace files can be pinned (judged
 * on the file a link really reaches), and never a credential file.
 */
export function pinRefusal(root: string | undefined, filePath: string): string | null {
  if (!root) return null;
  const real = realWorkspaceRelative(root, filePath);
  if (real === null) {
    return `"${filePath}" is outside the workspace. Only workspace files can be pinned.`;
  }
  if (isSensitiveFile(filePath) || isSensitiveFile(real)) {
    return `"${filePath}" looks like a credential file. It can't be pinned: pins are saved in .sidecar/pins.json and sent to the model.`;
  }
  return null;
}

class PinnedEntryItem implements TreeItem {
  readonly label: string;
  readonly description: string;
  readonly tooltip: string;
  readonly iconPath: ThemeIcon;
  readonly collapsibleState = TreeItemCollapsibleState.None;
  readonly contextValue = 'pinnedEntry';
  readonly command = undefined;

  constructor(readonly entry: PinnedEntry) {
    this.label = entry.label;
    this.description = entry.boost !== 1.0 ? `boost: ${entry.boost}` : entry.path;
    this.tooltip = `${entry.path}\nPinned: ${new Date(entry.pinnedAt).toLocaleString()}\n\n${entry.content.slice(0, 200)}${entry.content.length > 200 ? '…' : ''}`;
    this.iconPath = new ThemeIcon('pin');
  }
}

class PinnedMemoryTreeProvider implements TreeDataProvider<PinnedEntryItem> {
  private readonly _onDidChangeTreeData = new EventEmitter<PinnedEntryItem | undefined>();
  readonly onDidChangeTreeData: Event<PinnedEntryItem | undefined> = this._onDidChangeTreeData.event;

  constructor(private readonly store: PinnedMemoryStore | null) {
    store?.setOnChange(() => this._onDidChangeTreeData.fire(undefined));
  }

  getTreeItem(element: PinnedEntryItem): TreeItem {
    return element;
  }

  getChildren(): PinnedEntryItem[] {
    if (!this.store?.isReady()) return [];
    return this.store.getEntries().map((e) => new PinnedEntryItem(e));
  }

  refresh(): void {
    this._onDidChangeTreeData.fire(undefined);
  }
}

export function registerPinnedMemoryView(context: ExtensionContext, store: PinnedMemoryStore | null): Disposable {
  const provider = new PinnedMemoryTreeProvider(store);
  const treeView = window.createTreeView(VIEW_ID, { treeDataProvider: provider, showCollapseAll: false });

  const pinCmd = commands.registerCommand('sidecar.pinToMemory', async () => {
    if (!store) {
      void window.showErrorMessage(
        'SideCar: Pinned Memory is disabled. Enable sidecar.pinnedMemory.enabled in settings.',
      );
      return;
    }
    const root = getWorkspaceRoot();
    const input = await window.showInputBox({
      prompt: 'Enter a file path to pin (relative to workspace root)',
      placeHolder: 'docs/architecture.md',
    });
    if (!input) return;

    const absPath = root ? path.resolve(root, input) : input;
    const refusal = pinRefusal(root, absPath);
    if (refusal) {
      void window.showErrorMessage(`SideCar: ${refusal}`);
      return;
    }
    let content: string;
    try {
      content = await fs.readFile(absPath, 'utf8');
    } catch {
      void window.showErrorMessage(`SideCar: Cannot read file: ${input}`);
      return;
    }

    const label = await window.showInputBox({
      prompt: 'Label for this pin (press Enter to use filename)',
      value: path.basename(input),
    });

    await store.pin(input, content, { label: label || path.basename(input) });
    void window.showInformationMessage(`SideCar: Pinned "${label || path.basename(input)}" to memory`);
  });

  const unpinCmd = commands.registerCommand('sidecar.unpinMemory', async (item?: PinnedEntryItem) => {
    if (!store) return;
    if (item) {
      await store.unpin(item.entry.id);
      return;
    }
    const entries = store.getEntries();
    if (entries.length === 0) {
      void window.showInformationMessage('SideCar: No pinned memory entries.');
      return;
    }
    const pick = await window.showQuickPick(
      entries.map((e) => ({ label: e.label, description: e.path, id: e.id })),
      { placeHolder: 'Select an entry to unpin' },
    );
    if (pick) {
      await store.unpin(pick.id);
    }
  });

  const refreshCmd = commands.registerCommand('sidecar.pinnedMemory.refresh', async () => {
    if (!store) return;
    // Re-read content for all entries from disk
    const root = getWorkspaceRoot();
    for (const entry of store.getEntries()) {
      try {
        const absPath = root ? path.resolve(root, entry.path) : entry.path;
        // pins.json is committed, so an entry may not have been made here.
        if (pinRefusal(root, absPath.replace(/#selection$/, ''))) continue;
        const fresh = await fs.readFile(absPath, 'utf8');
        await store.updateContent(entry.id, fresh);
      } catch {
        // File may have been deleted — leave stale content in place
      }
    }
    provider.refresh();
    void window.showInformationMessage('SideCar: Pinned memory refreshed');
  });

  // Also register "Pin active file" as a convenience
  const pinActiveCmd = commands.registerCommand('sidecar.pinActiveFileToMemory', async () => {
    if (!store) {
      void window.showErrorMessage(
        'SideCar: Pinned Memory is disabled. Enable sidecar.pinnedMemory.enabled in settings.',
      );
      return;
    }
    const editor = window.activeTextEditor;
    if (!editor) {
      void window.showErrorMessage('SideCar: No active file to pin.');
      return;
    }
    const root = getWorkspaceRoot();
    const absPath = editor.document.uri.fsPath;
    const relPath = root ? path.relative(root, absPath) : absPath;
    const refusal = pinRefusal(root, absPath);
    if (refusal) {
      void window.showErrorMessage(`SideCar: ${refusal}`);
      return;
    }
    const content = editor.document.getText();
    const label = path.basename(absPath);
    await store.pin(relPath, content, { label });
    void window.showInformationMessage(`SideCar: Pinned "${label}" to memory`);
  });

  // Handle "pin selection" — pin just the selected text with a label
  const pinSelectionCmd = commands.registerCommand('sidecar.pinSelectionToMemory', async () => {
    if (!store) {
      void window.showErrorMessage(
        'SideCar: Pinned Memory is disabled. Enable sidecar.pinnedMemory.enabled in settings.',
      );
      return;
    }
    const editor = window.activeTextEditor;
    if (!editor) return;
    const selectionRefusal = pinRefusal(getWorkspaceRoot(), editor.document.uri.fsPath);
    if (selectionRefusal) {
      void window.showErrorMessage(`SideCar: ${selectionRefusal}`);
      return;
    }
    const selection = editor.document.getText(editor.selection.isEmpty ? undefined : editor.selection);
    if (!selection?.trim()) {
      void window.showErrorMessage('SideCar: Select some text to pin.');
      return;
    }
    const label = await window.showInputBox({
      prompt: 'Label for this pinned selection',
      placeHolder: 'e.g. "Domain invariants"',
    });
    if (!label) return;
    const root = getWorkspaceRoot();
    const absPath = editor.document.uri.fsPath;
    const relPath = root ? path.relative(root, absPath) : absPath;
    await store.pin(`${relPath}#selection`, selection, { label });
    void window.showInformationMessage(`SideCar: Pinned "${label}" to memory`);
  });

  context.subscriptions.push(treeView, pinCmd, unpinCmd, refreshCmd, pinActiveCmd, pinSelectionCmd);

  return treeView;
}
