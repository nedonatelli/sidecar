import { window, workspace, Uri } from 'vscode';
import type { ChatState } from '../chatState.js';
import type { ContentBlock } from '../../ollama/types.js';
import { getContentText } from '../../ollama/types.js';
import { getConfig } from '../../config/settings.js';
import { getWorkspaceRoot } from '../../config/workspace.js';

// ---------------------------------------------------------------------------
// Chat utility handlers — stateless UI operations that read/write ChatState
// but do not invoke the agent loop or connection machinery.
// ---------------------------------------------------------------------------

export async function handleShowSystemPrompt(state: ChatState): Promise<void> {
  const config = getConfig();

  const pkg = state.context.extension?.packageJSON || {};
  const extensionVersion = pkg.version || 'unknown';
  const repoUrl = pkg.repository?.url || 'https://github.com/nedonatelli/sidecar';
  const docsUrl = 'https://nedonatelli.github.io/sidecar/';
  let systemPrompt = `You are SideCar v${extensionVersion}, an AI coding assistant running inside VS Code. GitHub: ${repoUrl} | Docs: ${docsUrl}\nProject root: ${getWorkspaceRoot()}\n\n(Use /verbose to see the full prompt sent during agent runs)`;

  const sidecarMd = await state.loadSidecarMd();
  if (sidecarMd) {
    systemPrompt += `\n\nProject instructions (from ${state.sidecarMdSource}):\n${sidecarMd}`;
  }

  const userSystemPrompt = config.systemPrompt;
  if (userSystemPrompt) {
    systemPrompt += `\n\n${userSystemPrompt}`;
  }

  state.postMessage({ command: 'verboseLog', content: systemPrompt, verboseLabel: 'System Prompt' });
}

export function handleDeleteMessage(state: ChatState, index: number): void {
  if (index < 0 || index >= state.messages.length) return;
  // A notice, not an `error`: the webview ends the run on an error (#419).
  if (state.abortController) {
    state.postMessage({
      command: 'notice',
      content: 'Cannot delete a message while the agent is running. Press Escape to stop the run first.',
    });
    return;
  }
  // A message carrying tool calls or results keeps them: removing an assistant
  // turn's tool_use orphans the next message's tool_result (and the reverse),
  // and OpenAI-compatible backends then return 400 on every later turn (#563).
  // Only its text goes.
  const message = state.messages[index];
  if (Array.isArray(message.content)) {
    const isToolBlock = (b: { type: string }) => b.type === 'tool_use' || b.type === 'tool_result';
    if (message.content.some(isToolBlock)) {
      const kept = message.content.filter(isToolBlock);
      if (kept.length === message.content.length) {
        state.postMessage({ command: 'notice', content: 'This message holds only tool activity; nothing to delete.' });
        return;
      }
      state.messages[index] = { ...message, content: kept };
      state.saveHistory();
      return;
    }
  }
  state.messages.splice(index, 1);
  state.saveHistory();
}

export async function handleExportChat(state: ChatState): Promise<void> {
  if (state.messages.length === 0) return;
  const lines: string[] = [];
  for (const msg of state.messages) {
    const label = msg.role === 'user' ? '## User' : '## Assistant';
    const text = getContentText(msg.content);
    lines.push(`${label}\n\n${text}\n`);
  }
  const content = lines.join('\n---\n\n');
  const uri = await window.showSaveDialog({
    filters: { Markdown: ['md'] },
    defaultUri: Uri.file('sidecar-chat.md'),
  });
  if (!uri) return;
  await workspace.fs.writeFile(uri, Buffer.from(content, 'utf-8'));
  window.showInformationMessage(`Chat exported to ${uri.fsPath.split('/').pop()}`);
}

/** An image pasted or dropped into the chat input, as the webview sends it. */
export interface PromptImage {
  mediaType: string;
  data: string;
}

/** A prompt's content with its images: the image blocks, then the text. */
export function userContentWithImages(text: string, images: PromptImage[]): ContentBlock[] {
  const content: ContentBlock[] = images.map((img) => ({
    type: 'image' as const,
    source: { type: 'base64' as const, media_type: img.mediaType as 'image/png', data: img.data },
  }));
  content.push({ type: 'text', text: text || '' });
  return content;
}
