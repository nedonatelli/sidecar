import * as path from 'path';
import * as vscode from 'vscode';
import type { SideCarClient } from '../ollama/client.js';

interface Repository {
  rootUri: vscode.Uri;
  inputBox: { value: string };
  diff(staged: boolean): Promise<string>;
}

interface GitExtension {
  getAPI(version: 1): { repositories: Repository[] };
}

/**
 * The repository the command is for: the one whose `scm/title` button was
 * clicked (VS Code passes its SourceControl), else the one holding the active
 * editor's file, else the only one. It used to be `repositories[0]` always, so
 * in a two-repo workspace repo B's button wrote repo A's message into repo A (#580).
 */
function pickRepository(repositories: Repository[], sourceControl?: { rootUri?: vscode.Uri }): Repository | undefined {
  const byRoot = (fsPath: string | undefined) =>
    fsPath ? repositories.find((r) => r.rootUri?.fsPath === fsPath) : undefined;
  const clicked = byRoot(sourceControl?.rootUri?.fsPath);
  if (clicked) return clicked;
  const file = vscode.window.activeTextEditor?.document.uri.fsPath;
  if (file) {
    const holding = repositories
      .filter((r) => r.rootUri && (file === r.rootUri.fsPath || file.startsWith(r.rootUri.fsPath + path.sep)))
      .sort((a, b) => b.rootUri.fsPath.length - a.rootUri.fsPath.length)[0];
    if (holding) return holding;
  }
  return repositories[0];
}

export async function suggestCommitMessage(
  createClient: () => SideCarClient,
  sourceControl?: { rootUri?: vscode.Uri },
): Promise<void> {
  const gitExt = vscode.extensions.getExtension<GitExtension>('vscode.git');
  if (!gitExt) {
    vscode.window.showErrorMessage('SideCar: git extension not found.');
    return;
  }
  const gitApi = gitExt.exports.getAPI(1);
  const repo = pickRepository(gitApi.repositories, sourceControl);
  if (!repo) {
    vscode.window.showErrorMessage('SideCar: no git repository found.');
    return;
  }

  const diff = await repo.diff(true);
  if (!diff.trim()) {
    vscode.window.showInformationMessage('SideCar: No staged changes.');
    return;
  }

  // 400 chars was a few lines of the first file, so the message described a
  // fraction of the change (#118).
  const MAX_DIFF_CHARS = 8000;
  const shownDiff = diff.length > MAX_DIFF_CHARS ? `${diff.slice(0, MAX_DIFF_CHARS)}\n[diff truncated]` : diff;
  const prompt = `Write a conventional-commit message (type(scope): subject, then a blank line and bullet body if needed) for these staged changes. Max 100 chars subject. Output ONLY the commit message:\n\n\`\`\`diff\n${shownDiff}\n\`\`\``;

  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: 'SideCar: generating commit message…',
      cancellable: true,
    },
    async (_progress, token) => {
      const abortController = new AbortController();
      token.onCancellationRequested(() => abortController.abort());

      const client = createClient();
      let message = '';

      // Set the box only for a finished message: a cancelled or failed stream
      // used to overwrite whatever was there with a partial one, and an error
      // surfaced as an unhandled rejection (#580).
      try {
        for await (const event of client.streamChat(
          [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
          abortController.signal,
        )) {
          if (event.type === 'text') {
            message += event.text;
          }
        }
      } catch (err) {
        if (abortController.signal.aborted) return;
        vscode.window.showErrorMessage(`SideCar: could not generate a commit message: ${(err as Error).message}`);
        return;
      }
      if (abortController.signal.aborted || !message.trim()) return;

      repo.inputBox.value = message.trim();
    },
  );
}
