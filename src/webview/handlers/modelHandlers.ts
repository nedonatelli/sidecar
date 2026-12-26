import { window } from 'vscode';
import type { ChatState } from '../chatState.js';
import { getConfig } from '../../config/settings.js';
import { probeModelToolSupport, deleteOllamaModel } from '../../ollama/ollamaBackend.js';
import { parseHuggingFaceRef } from '../../ollama/huggingface.js';
import { loadModels } from './modelLoader.js';
import { handleHuggingFaceInstall } from './hfInstallFlow.js';

export { loadModels } from './modelLoader.js';

/**
 * Chats with an install in flight. Installs share one abort controller and one
 * progress bar, so a second install overwrote the first's Cancel target, and
 * the first one finishing cleared the second's (#120). One at a time.
 */
const installing = new WeakSet<ChatState>();

export async function handleInstallModel(state: ChatState, modelName: string): Promise<void> {
  if (installing.has(state)) {
    state.postMessage({
      command: 'assistantMessage',
      content: `Another model install is still running. Wait for it to finish, or cancel it, before installing **${modelName}**.\n\n`,
    });
    return;
  }
  installing.add(state);
  try {
    await installModel(state, modelName);
  } finally {
    installing.delete(state);
  }
}

async function installModel(state: ChatState, modelName: string): Promise<void> {
  // HuggingFace inspection + safetensors/GGUF classification only applies to
  // local Ollama. Other backends have their own management APIs.
  if (state.client.isLocalOllama()) {
    let pullName = modelName;
    const hfRef = parseHuggingFaceRef(modelName);

    if (hfRef) {
      const handled = await handleHuggingFaceInstall(state, hfRef, modelName);
      if (!handled.shouldFallThroughToPull) return;
      pullName = handled.pullName;
    }

    await runOllamaPull(state, pullName);
    return;
  }

  // Other non-Ollama backends: pass the model name directly.
  state.client.updateModel(modelName);
  state.postMessage({ command: 'setCurrentModel', currentModel: modelName });
  await loadModels(state);
}

async function verifyModelLoads(baseUrl: string, model: string): Promise<string | null> {
  try {
    const response = await fetch(`${baseUrl}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, prompt: '', keep_alive: '30s' }),
      signal: AbortSignal.timeout(30000),
    });
    if (response.ok) return null;

    let detail = `${response.status} ${response.statusText}`;
    try {
      const body = (await response.json()) as { error?: string };
      if (body.error) detail = body.error;
    } catch {
      /* use status line */
    }

    if (response.status === 500 && detail.includes('unable to load model')) {
      return (
        `Ollama pulled the model successfully but cannot load it: ${detail}\n\n` +
        'This usually means the GGUF was built with a model architecture that ' +
        "Ollama's engine doesn't fully support for HuggingFace imports yet. " +
        'Check if an official Ollama library version exists (e.g. `ollama pull qwen3.5:9b`).'
      );
    }
    return `Model verification failed: ${detail}`;
  } catch {
    return null;
  }
}

async function runOllamaPull(state: ChatState, pullName: string): Promise<void> {
  state.installAbortController = new AbortController();

  try {
    state.postMessage({
      command: 'installProgress',
      modelName: pullName,
      progress: 'Starting...',
    });

    for await (const progress of state.client.pullModel(pullName, state.installAbortController.signal)) {
      let progressMessage = progress.status;

      if (progress.total && progress.completed !== undefined) {
        const percent = Math.round((progress.completed / progress.total) * 100);
        const completedMB = (progress.completed / 1024 / 1024).toFixed(1);
        const totalMB = (progress.total / 1024 / 1024).toFixed(1);
        const progressBar = `[${'█'.repeat(Math.round(percent / 5))}${'░'.repeat(20 - Math.round(percent / 5))}]`;
        progressMessage = `${progressBar} ${percent}% (${completedMB}MB / ${totalMB}MB) — ${progress.status}`;
      } else if (progress.total && progress.completed === undefined) {
        const totalMB = (progress.total / 1024 / 1024).toFixed(1);
        progressMessage = `📥 ${progressMessage} (${totalMB}MB)`;
      }

      state.postMessage({
        command: 'installProgress',
        modelName: pullName,
        progress: progressMessage,
      });
    }

    state.postMessage({ command: 'installProgress', modelName: pullName, progress: 'Verifying model loads...' });

    if (state.client.isLocalOllama()) {
      const loadError = await verifyModelLoads(getConfig().baseUrl, pullName);
      if (loadError) {
        state.postMessage({ command: 'installComplete', modelName: pullName });
        state.postMessage({
          command: 'assistantMessage',
          content: `**Warning:** ${loadError}\n\n`,
        });
        return;
      }
    }

    state.client.updateModel(pullName);
    state.postMessage({ command: 'installComplete', modelName: pullName });

    await new Promise((resolve) => setTimeout(resolve, 500));

    if (state.client.isLocalOllama()) {
      const hasTools = await probeModelToolSupport(getConfig().baseUrl, pullName);
      if (!hasTools) {
        state.postMessage({
          command: 'assistantMessage',
          content: `ℹ️ **${pullName}** does not support tool use. You can use it for chat, code explanation, and refactoring suggestions — but agent mode (autonomous code changes) won't be available with this model.\n\n`,
        });
      }
    }

    state.postMessage({ command: 'setCurrentModel', currentModel: pullName });
    await loadModels(state);
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      state.postMessage({ command: 'installComplete', modelName: pullName });
      return;
    }
    state.postMessage({ command: 'installComplete', modelName: pullName });
    state.postMessage({
      command: 'error',
      content: `Failed to install ${pullName}: ${err instanceof Error ? err.message : String(err)}`,
    });
  } finally {
    state.installAbortController = null;
  }
}

export async function handleDeleteModel(state: ChatState, modelName: string): Promise<void> {
  if (!state.client.isLocalOllama()) return;

  const confirm = await window.showWarningMessage(
    `Delete model "${modelName}" from Ollama? This cannot be undone.`,
    { modal: true },
    'Delete',
  );
  if (confirm !== 'Delete') return;

  const config = getConfig();
  try {
    await deleteOllamaModel(config.baseUrl, modelName);
    await loadModels(state);
  } catch (err) {
    state.postMessage({
      command: 'error',
      content: `Failed to delete ${modelName}: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
}

/** @deprecated Use `modelSupportsTools` from ollamaBackend directly. Re-exported for test backward compat. */
export { modelSupportsTools } from '../../ollama/ollamaBackend.js';
