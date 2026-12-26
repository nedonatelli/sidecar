/**
 * Pure message-builder helpers for the chat webview lifecycle.
 *
 * Extracted from ChatViewProvider.resolveWebviewView / pushUiSettings so
 * the construction logic is testable without instantiating ChatViewProvider
 * (which requires a live WebviewView + all its deps).
 */

import * as path from 'path';
import type { ExtensionMessage } from './chatWebview.js';
import { detectProvider, type SideCarConfig } from '../config/settings.js';
import {
  ANTHROPIC_PICKER_LEVELS,
  OPENAI_PICKER_LEVELS,
  effectiveThinkingEffort,
  ollamaPickerLevels,
} from '../ollama/thinkingEffort.js';
import { getOllamaThinkingValues } from '../ollama/ollamaBackend.js';

/** Config keys whose changes should trigger a UI settings push. */
export const UI_CONFIG_KEYS = [
  'sidecar.chatDensity',
  'sidecar.chatFontSize',
  'sidecar.chatAccentColor',
  'sidecar.voice.enabled',
] as const;

export function buildUiSettingsMessage(cfg: {
  chatDensity: 'compact' | 'normal' | 'comfortable';
  chatFontSize: number;
  chatAccentColor: string;
  voiceEnabled: boolean;
}): ExtensionMessage {
  return {
    command: 'uiSettings',
    chatDensity: cfg.chatDensity,
    chatFontSize: cfg.chatFontSize,
    chatAccentColor: cfg.chatAccentColor,
    voiceEnabled: cfg.voiceEnabled,
  };
}

/**
 * Config keys whose changes should re-sync the header's Thinking picker: its
 * value, the older on/off setting it replaces, the model (an Ollama model has
 * its own levels) and the backend, which decides which levels are offered.
 */
export const THINKING_CONFIG_KEYS = [
  'sidecar.thinking.effort',
  'sidecar.ollama.disableThinking',
  'sidecar.model',
  'sidecar.baseUrl',
  'sidecar.provider',
] as const;

/**
 * The levels the header's Thinking picker offers on a backend (#655), or null
 * where SideCar sends no level (Copilot, Kickstand). On Ollama they are the
 * current model's, from `/api/show`; pass them as `ollamaValues`.
 */
export function thinkingPickerLevels(
  provider: ReturnType<typeof detectProvider>,
  ollamaValues: (string | boolean)[] | null,
): string[] | null {
  switch (provider) {
    case 'ollama':
      return ollamaPickerLevels(ollamaValues);
    case 'anthropic':
    case 'bedrock':
      return [...ANTHROPIC_PICKER_LEVELS];
    case 'openai':
    case 'openai-compat':
    case 'openrouter':
    case 'groq':
    case 'fireworks':
    case 'gemini':
      return [...OPENAI_PICKER_LEVELS];
    default:
      return null;
  }
}

/**
 * The header's Thinking picker state: the levels the backend (and, on Ollama,
 * the model) accepts, and the level in force. A level set in settings that
 * the list lacks is kept in it, so the picker shows what is set.
 */
export function buildThinkingStateMessage(
  cfg: Pick<SideCarConfig, 'baseUrl' | 'provider' | 'ollamaDisableThinking' | 'thinkingEffort'>,
  ollamaValues: (string | boolean)[] | null = null,
): ExtensionMessage {
  const levels = thinkingPickerLevels(detectProvider(cfg.baseUrl, cfg.provider), ollamaValues);
  const level = effectiveThinkingEffort(cfg);
  if (levels && !levels.includes(level)) levels.push(level);
  return {
    command: 'thinkingState',
    thinkingSupported: levels !== null,
    thinkingLevels: levels ?? [],
    thinkingLevel: level,
    thinkingEnabled: level !== 'off',
  };
}

/**
 * The picker state for the current settings, reading the model's levels from
 * Ollama when that is the backend. An unreachable Ollama gives the on/off
 * choices the header switch had.
 */
export async function currentThinkingState(
  cfg: Pick<SideCarConfig, 'baseUrl' | 'provider' | 'model' | 'ollamaDisableThinking' | 'thinkingEffort'>,
): Promise<ExtensionMessage> {
  const values =
    detectProvider(cfg.baseUrl, cfg.provider) === 'ollama'
      ? await getOllamaThinkingValues(cfg.baseUrl, cfg.model).catch(() => null)
      : null;
  return buildThinkingStateMessage(cfg, values);
}

export function buildAgentModeMessage(cfg: {
  agentMode: string;
  customModes: { name: string; description: string }[];
}): ExtensionMessage {
  return {
    command: 'setAgentMode',
    agentMode: cfg.agentMode,
    customModes: cfg.customModes,
  };
}

/**
 * Build the activeFileChanged message.
 * Pass the absolute file path when an editor is focused, or undefined to
 * clear the active-file bar.
 */
export function buildActiveFileMessage(filePath: string | undefined): ExtensionMessage {
  if (!filePath) return { command: 'activeFileChanged', fileName: undefined };
  return {
    command: 'activeFileChanged',
    fileName: path.basename(filePath),
    filePath,
  };
}
