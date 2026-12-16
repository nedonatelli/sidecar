import type { ChatMessage } from '../ollama/types.js';
import type { ExtensionMessage } from './chatWebview.js';

/** The parts of ChatState that replacing the conversation touches. Plain fields, so callers can test without VS Code. */
export interface ConversationOwner {
  messages: ChatMessage[];
  autoSave(): void;
  abort(): void;
  cancelCallbacks: (() => void) | null;
  abortController: unknown;
  chatGeneration: number;
  currentSteerDisposer: (() => void) | null;
  currentSteerQueue: unknown;
  currentSessionId: unknown;
  clearPendingInteractions(): void;
  postMessage(msg: ExtensionMessage): void;
  saveHistory(): void;
}

/**
 * Swap the open conversation for `messages`. The one teardown that loading a
 * session, importing a handoff and resuming a checkpoint all need. Handoff
 * import and checkpoint resume used to skip parts of it: with a plan pending,
 * importing a handoff and typing "ok" ran the OLD plan and replaced the
 * imported conversation (#563).
 *
 * Saves the current conversation first, stops its run and anything that run
 * would still post, bumps the generation so a run that finishes anyway can't
 * write back, drops the steer queue and every pending interaction, then
 * installs the new messages and tells the webview.
 */
export function replaceConversation(state: ConversationOwner, messages: ChatMessage[], sessionId: string | null): void {
  state.autoSave();
  state.abort();
  state.cancelCallbacks?.();
  state.abortController = null;
  state.cancelCallbacks = null;
  state.chatGeneration++;
  state.currentSteerDisposer?.();
  state.currentSteerDisposer = null;
  state.currentSteerQueue = null;
  state.postMessage({ command: 'steerQueueUpdate', steerQueue: [], steerEnabled: false });
  state.clearPendingInteractions();
  state.messages = messages;
  state.currentSessionId = sessionId;
  state.saveHistory();
  state.postMessage({ command: 'chatCleared' });
  state.postMessage({ command: 'init', messages: state.messages });
}
