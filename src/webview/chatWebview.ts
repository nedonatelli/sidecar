import type { Webview } from 'vscode';
import { Uri } from 'vscode';
import type { GitHubAction } from '../github/types.js';
import type { ChatMessage } from '../ollama/types.js';
import { getConfig, MENU_BACKEND_PROFILES, CUSTOM_ENDPOINT_ENTRY, detectActiveProfileId } from '../config/settings.js';
import * as crypto from 'crypto';

export interface WebviewMessage {
  command:
    | 'webviewReady'
    | 'userMessage'
    | 'abort'
    | 'changeModel'
    | 'installModel'
    | 'cancelInstall'
    | 'attachFile'
    | 'saveCodeBlock'
    | 'createFile'
    | 'runCommand'
    | 'moveFile'
    | 'github'
    | 'openExternal'
    | 'openSettings'
    | 'newChat'
    | 'exportChat'
    | 'executePlan'
    | 'revisePlan'
    | 'rejectPlan'
    | 'batch'
    | 'saveSession'
    | 'loadSession'
    | 'deleteSession'
    | 'listSessions'
    | 'insight'
    | 'spec'
    | 'generateDoc'
    | 'changeAgentMode'
    | 'confirmResponse'
    | 'clarifyResponse'
    | 'scanStaged'
    | 'usage'
    | 'context'
    | 'generateTests'
    | 'lint'
    | 'deps'
    | 'scaffold'
    | 'generateCommit'
    | 'revertFile'
    | 'acceptAllChanges'
    | 'deleteMessage'
    | 'toggleVerbose'
    | 'setThinkingLevel'
    | 'compactContext'
    | 'showSystemPrompt'
    | 'reconnect'
    | 'getSkillsForMenu'
    | 'audit'
    | 'insights'
    | 'explainToolDecision'
    | 'mcpStatus'
    | 'initProject'
    | 'bgStart'
    | 'bgStop'
    | 'forkStart'
    | 'arenaStart'
    | 'arenaAgentStart'
    | 'regenSection'
    | 'switchBackend'
    | 'deleteModel'
    | 'reviewChanges'
    | 'prSummary'
    | 'createDraftPR'
    | 'analyzeCi'
    | 'reviewPrComments'
    | 'respondPrComments'
    | 'markPrReady'
    | 'checkPrCi'
    | 'commitMessage'
    | 'listMemories'
    | 'searchMemories'
    | 'droppedPaths'
    | 'attachActiveFile'
    | 'steerEnqueue'
    | 'steerCancel'
    | 'steerEdit'
    | 'resume'
    | 'stopAutoMode'
    | 'executeExtensionCommand'
    | 'notebookStart'
    | 'notebookExit'
    | 'requestFileCompletion'
    | 'regenerateResponse'
    | 'refreshModels'
    | 'restartOllama'
    | 'startVoice'
    | 'voiceAudio'
    | 'editMessage'
    | 'cancelEditPlanFile'
    | 'rejectEditPlanFile'
    | 'openSkillPicker';
  images?: { mediaType: string; data: string }[];
  stackMode?: boolean;
  text?: string;
  model?: string;
  agentMode?: string;
  confirmId?: string;
  confirmed?: boolean;
  profileId?: string;
  modelId?: string;
  code?: string;
  language?: string;
  filePath?: string;
  /** The files a change summary showed -- sent with 'acceptAllChanges'. */
  filePaths?: string[];
  sourcePath?: string;
  destPath?: string;
  action?: GitHubAction;
  url?: string;
  repo?: string;
  number?: number;
  title?: string;
  body?: string;
  head?: string;
  base?: string;
  ref1?: string;
  ref2?: string;
  ghPath?: string;
  count?: number;
  index?: number;
  tag?: string;
  draft?: boolean;
  prerelease?: boolean;
  generateNotes?: boolean;
  toolCallId?: string;
  /** Command ID for 'executeExtensionCommand'. Must be in the handler's allowlist. */
  commandId?: string;
  /** Arguments forwarded to the command for 'executeExtensionCommand'. */
  args?: unknown[];
  /** Arena: pre-selected model IDs (may be empty — triggers QuickPick). */
  models?: string[];
  /** Selective regen: the text the user highlighted inside an assistant message. */
  selectedText?: string;
  /** Selective regen: optional user guidance for how to rewrite the selection. */
  instruction?: string;
  /** Selective regen: webview-side message counter index of the target message. */
  msgIndex?: number;
  /** Filesystem paths dropped into the chat webview. */
  paths?: string[];
  /** Edit plan: op type for revert ('create' | 'edit' | 'delete'). */
  op?: 'create' | 'edit' | 'delete';
  /** Steer queue: the id of a pending steer for cancel/edit. */
  steerId?: string;
  /** Steer queue: urgency for a new submission. */
  steerUrgency?: 'nudge' | 'interrupt';
  /** Whether the active editor file was explicitly toggled into context by the user. */
  activeFileIncluded?: boolean;
  /** Voice input: base64-encoded Float32 PCM at 16 kHz (local path) or empty string (error). */
  pcmBase64?: string;
  /** Voice input: 'audio/pcm-f32le' for local path, raw mime for server fallback path. */
  mimeType?: string;
  /** setThinkingLevel: the level chosen in the header's Thinking picker (#655). */
  thinkingLevel?: string;
}

export interface ExtensionMessage {
  command:
    | 'init'
    | 'assistantMessage'
    | 'finalizeAssistantMessage'
    | 'error'
    | 'done'
    | 'syncMessageIndices'
    | 'setLoading'
    | 'setModels'
    | 'setCurrentModel'
    | 'installProgress'
    | 'installComplete'
    | 'fileAttached'
    | 'filesAttached'
    | 'imageAttached'
    | 'fileMoved'
    | 'githubResult'
    | 'commandResult'
    | 'chatCleared'
    | 'addUserMessage'
    | 'notice'
    | 'toolCall'
    | 'toolResult'
    | 'toolOutput'
    | 'setAgentMode'
    | 'thinking'
    | 'planReady'
    | 'sessionList'
    | 'threadSwitched'
    | 'agentProgress'
    | 'confirm'
    | 'dismissConfirm'
    | 'clarify'
    | 'changeSummary'
    | 'verboseLog'
    | 'typingStatus'
    | 'onboarding'
    | 'skillsMenu'
    | 'suggestNextSteps'
    | 'bgStatusUpdate'
    | 'bgOutput'
    | 'bgComplete'
    | 'resumeAvailable'
    | 'steerQueueUpdate'
    | 'editPlanCard'
    | 'editPlanProgress'
    | 'uiSettings'
    | 'injectPrompt'
    | 'autoModeTaskUpdate'
    | 'autoModeDone'
    | 'activeFileChanged'
    | 'contextFill'
    | 'setActiveBackendProfile'
    | 'thinkingState'
    | 'fileCompletionList'
    | 'batchProgress'
    | 'regenSectionResult'
    | 'voiceResult'
    | 'indexingStatus';
  /** indexingStatus: activation/indexing progress shown as a banner in the chat. */
  indexingPhase?: 'indexing' | 'ready';
  indexingDetail?: string;
  /** Selective regen result: the original selected text and the replacement. */
  originalText?: string;
  newText?: string;
  /** Selective regen: which message div (by webview counter) to update. */
  msgIndex?: number;
  /** Active backend profile id sent with 'setActiveBackendProfile'. */
  activeBackendProfileId?: string | null;
  agentMode?: string;
  toolName?: string;
  toolCallId?: string;
  isDiff?: boolean;
  /** Set on `toolResult` when the content is trusted, pre-built HTML (render_viz / db_*). */
  isHtml?: boolean;
  confirmId?: string;
  confirmActions?: string[];
  /** Unified diff to render inline in the confirm card. */
  diffBlock?: string;
  clarifyId?: string;
  clarifyOptions?: string[];
  clarifyAllowCustom?: boolean;
  supportsTools?: boolean;
  iteration?: number;
  maxIterations?: number;
  elapsedMs?: number;
  estimatedTokens?: number;
  messageCount?: number;
  /** syncMessageIndices: how far history before the turn moved toward the front. */
  shift?: number;
  /** syncMessageIndices: the first index the webview stamped during the turn. */
  turnStart?: number;
  /** syncMessageIndices: state.messages index of the turn's final answer. */
  lastAssistantIndex?: number;
  messagesRemaining?: number;
  atCapacity?: boolean;
  errorType?:
    | 'connection'
    | 'auth'
    | 'model'
    | 'timeout'
    | 'rate_limit'
    | 'server_error'
    | 'content_policy'
    | 'token_limit'
    | 'unknown';
  errorAction?: string;
  errorActionCommand?: string;
  errorModel?: string;
  content?: string;
  messages?: ChatMessage[];
  isLoading?: boolean;
  models?: LibraryModelUI[];
  /** Sent with 'setModels' — true when the active backend is local Ollama. */
  isLocalOllama?: boolean;
  currentModel?: string;
  modelName?: string;
  progress?: string;
  percent?: number;
  fileName?: string;
  fileContent?: string;
  /** Full filesystem path — sent with 'activeFileChanged'. */
  filePath?: string;
  /** Batch of files from a drag-drop or multi-select attach. */
  files?: { fileName: string; fileContent: string }[];
  githubAction?: GitHubAction;
  githubData?: unknown;
  mediaType?: string;
  data?: string;
  changeSummary?: { filePath: string; diff: string; isNew: boolean; isDeleted: boolean }[];
  expandThinking?: boolean;
  /** thinkingState: whether the header's Thinking switch applies (Ollama only). */
  thinkingSupported?: boolean;
  /** thinkingState: false when the level in force is off (kept for older listeners). */
  thinkingEnabled?: boolean;
  /** thinkingState: the levels the picker offers, and the one in force (#655). */
  thinkingLevels?: string[];
  thinkingLevel?: string;
  chatDensity?: 'compact' | 'normal' | 'comfortable';
  chatFontSize?: number;
  chatAccentColor?: string;
  voiceEnabled?: boolean;
  verboseLabel?: string;
  skills?: { id: string; name: string; description: string }[];
  suggestions?: string[];
  customModes?: { name: string; description: string }[];
  bgRun?: {
    id: string;
    task: string;
    status: string;
    startedAt: number;
    completedAt?: number;
    output: string;
    error?: string;
    toolCalls: number;
  };
  bgRunId?: string;
  /**
   * Steer count carried on `resumeAvailable` so the persistent resume
   * strip  can show "(+N queued steers)" and the user
   * knows their queued intent will ride along on resume.
   */
  steerCount?: number;
  /**
   * Steer-queue snapshot broadcast to the webview whenever the queue
   * mutates (enqueue / cancel / edit / drain / clear). The strip UI
   * re-renders from this list — no client-side state synthesis.
   * Empty array clears the strip.
   */
  steerQueue?: { id: string; text: string; urgency: 'nudge' | 'interrupt'; createdAt: number }[];
  /**
   * Whether a steer-queue-attached agent run is currently active. Lets
   * the webview enable/disable the steer strip — no point showing it
   * when the user isn't mid-run.
   */
  steerEnabled?: boolean;
  /**
   * Planned Edits card payload . Fires once per
   * eligible multi-file turn, before the plan executes, so the user
   * sees the declared scope + dependency DAG before writes land. The
   * card is informational — to amend the plan, the user queues a steer
   * nudge that lands at the next iteration boundary.
   */
  editPlan?: {
    edits: { path: string; op: 'create' | 'edit' | 'delete'; rationale: string; dependsOn: string[] }[];
  };
  /**
   * Per-file status transition on an active Planned Edits card (v0.66
   * chunk 1, slim 4.4b). Webview finds the card row by `path` and
   * updates its status glyph + optional error-message tooltip.
   */
  editProgress?: {
    path: string;
    status: 'pending' | 'writing' | 'done' | 'failed' | 'aborted';
    errorMessage?: string;
  };
  /** Auto Mode task progress. Fires on each task state change. */
  autoModeTask?: {
    taskN: number;
    total: number;
    text: string;
    status: 'running' | 'done' | 'error';
    errorMessage?: string;
  };
  /** Auto Mode session result. Fires when the session ends. */
  autoModeResult?: {
    stoppedReason: string;
    tasksSucceeded: number;
    tasksFailed: number;
  };
  /** Workspace file paths for @-mention completion. Relative to workspace root. */
  completionFiles?: string[];
  /**
   * Facet or Fork batch progress snapshot. Sent before each worker
   * starts and after it finishes so the UI can track per-item status.
   */
  /** Voice input: transcribed text from the Whisper backend. */
  voiceText?: string;
  /** Voice input: error message when transcription fails. */
  voiceError?: string;
  batchProgress?: {
    kind: 'facets' | 'forks';
    task: string;
    items: readonly {
      id: string;
      label: string;
      status: 'pending' | 'running' | 'done' | 'error';
      /** Facet's preferred model, rendered as a badge in the dispatch graphic. */
      model?: string;
    }[];
    doneCount: number;
    totalCount: number;
  };
  /** Context window fill. Used + total tokens for the progress indicator. */
  contextUsed?: number;
  contextTotal?: number;
}

export interface LibraryModelUI {
  name: string;
  installed: boolean;
  supportsTools?: boolean;
  /** Context window in tokens, when the backend exposes it (e.g., Kickstand). */
  contextLength?: number | null;
}

export function getChatWebviewHtml(webview: Webview, extensionUri: Uri): string {
  const stylesUri = webview.asWebviewUri(Uri.joinPath(extensionUri, 'media', 'chat.css'));
  const scriptUri = webview.asWebviewUri(Uri.joinPath(extensionUri, 'media', 'chat.js'));
  const githubCardsUri = webview.asWebviewUri(Uri.joinPath(extensionUri, 'media', 'chat', 'githubCards.js'));
  // Mermaid: the 5.2MB bundle is already lazy-loaded at runtime (script
  // element is only injected when the user sees their first diagram), but
  // users who never want diagrams can set `sidecar.enableMermaid = false`
  // to skip even the URI injection so chat.js renders ```mermaid as plain
  // code instead.
  const cfg = getConfig();
  const mermaidEnabled = cfg.enableMermaid;
  const mermaidUri = mermaidEnabled
    ? webview.asWebviewUri(Uri.joinPath(extensionUri, 'media', 'mermaid.min.js'))
    : null;
  const backendProfilesJson = JSON.stringify([
    ...MENU_BACKEND_PROFILES.map((p) => ({ id: p.id, name: p.name, description: p.description })),
    CUSTOM_ENDPOINT_ENTRY,
  ]);
  const activeProfileId = detectActiveProfileId(cfg.baseUrl, cfg.provider);
  const nonce = crypto.randomBytes(16).toString('base64');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <!-- CSP: 'unsafe-eval' required by mermaid.js (uses Function() for diagram rendering).
       connect-src limited to Ollama/Kickstand default ports only. -->
  <meta http-equiv="Content-Security-Policy"
    content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}' ${webview.cspSource} 'unsafe-eval'; img-src ${webview.cspSource} data: blob:; connect-src http://localhost:11434 http://localhost:11435 http://127.0.0.1:11434 http://127.0.0.1:11435;">
  <link rel="stylesheet" href="${stylesUri}">
</head>
<body data-nonce="${nonce}">
  <div id="header-wrapper">
    <div id="header">
      <div id="current-model">
        <button id="model-btn" aria-haspopup="true" aria-expanded="false" aria-label="Select model">
          <span id="model-name">Loading...</span>
          <span id="model-arrow">&#9662;</span>
        </button>
        <span id="chat-only-badge" class="hidden" title="This model does not support tool calling">
          <span class="chat-only-icon">ℹ️</span>
          <span class="chat-only-text">Chat-Only</span>
        </span>
      </div>
      <!--
        v0.62.2 q.1 — per-option tooltips explain what each mode
        actually does so new users don't need to dig through settings
        docs. Previously the picker listed only 4 of 6 shipped modes
        (review and audit were missing entirely, making those agent
        tiers invisible to anyone who didn't edit settings.json).
      -->
      <select id="agent-mode-select" class="agent-mode-select" aria-label="Agent mode">
        <option value="cautious" title="Ask before every write / command. Safest; slowest.">
          cautious
        </option>
        <option value="autonomous" title="Run tools without asking. Fastest; trust the agent.">
          autonomous
        </option>
        <option value="manual" title="Model proposes; you approve each step explicitly.">
          manual
        </option>
        <option value="plan" title="Produce a step-by-step plan first, then execute after approval.">
          plan
        </option>
        <option value="review" title="Buffer writes into a pending-review TreeView; accept per-file before they hit disk.">
          review
        </option>
        <option value="audit" title="All-or-nothing buffered writes + delete support; atomic accept/reject.">
          audit
        </option>
      </select>
      <div id="chat-actions">
        <!-- Thinking picker (#655): hidden until the extension sends thinkingState with this backend's levels. -->
        <label id="thinking-picker" class="hidden" data-tooltip="How much the model thinks before answering"><span class="thinking-icon" aria-hidden="true">&#128173;</span><select id="thinking-level" aria-label="Thinking level"></select></label>
        <button id="new-chat-btn" data-tooltip="New Chat" aria-label="New Chat">+</button>
        <button id="history-btn" data-tooltip="Conversation History" aria-label="Conversation History">&#128172;</button>
        <button id="compact-btn" data-tooltip="Compact Context" aria-label="Compact Context">&#9986;</button>
        <button id="settings-btn" data-tooltip="Settings" aria-label="Settings" aria-haspopup="true" aria-expanded="false">&#9776;</button>
      </div>
    </div>
    <div id="settings-menu" class="hidden" role="menu" aria-label="SideCar settings menu">
      <div id="settings-menu-main">
        <div class="settings-menu-section">
          <button id="backend-submenu-btn" class="settings-menu-item" role="menuitem" aria-haspopup="true">
            <div class="backend-profile-name" id="backend-submenu-label">Backend</div>
            <div class="backend-profile-desc">Switch provider profile &rsaquo;</div>
          </button>
        </div>
        <div class="settings-menu-section">
          <button class="settings-menu-item" data-action="exportChat" role="menuitem">Export chat as Markdown</button>
          <button class="settings-menu-item" data-action="openSettings" role="menuitem">Open SideCar settings...</button>
        </div>
      </div>
      <div id="settings-menu-backends" class="hidden">
        <button id="backend-submenu-back" class="settings-menu-item" role="menuitem">&lsaquo; Back</button>
        <div class="settings-menu-label">Backend</div>
        <div id="backend-profile-list"></div>
      </div>
    </div>
    <div id="activity-bar" class="hidden"></div>
    <div id="model-panel" class="hidden" role="dialog" aria-label="Model picker">
    <div id="model-panel-header">
      <span>Select Model</span>
      <div id="model-panel-actions">
        <button id="refresh-models-btn" data-tooltip="Refresh model list" aria-label="Refresh model list" title="Refresh model list">&#8635;</button>
        <button id="close-panel">&times;</button>
      </div>
    </div>
    <div id="ollama-actions" class="hidden">
      <button id="restart-ollama-btn" aria-label="Restart Ollama">Restart Ollama</button>
    </div>
    <div id="model-search-row">
      <input id="model-search-input" type="text" placeholder="Search models..." />
    </div>
    <div id="custom-model-row">
      <input id="custom-model-input" type="text" placeholder="Model name or HuggingFace URL..." />
      <button id="custom-model-use">Use</button>
    </div>
    <div id="model-list"></div>
  </div>
  <div id="sessions-panel" class="hidden" role="dialog" aria-label="Conversation history">
    <div id="sessions-panel-header">
      <span>Conversations</span>
      <button id="close-sessions">&times;</button>
    </div>
    <div id="sessions-search-wrap">
      <input id="sessions-search" type="search" placeholder="Filter conversations…" autocomplete="off" />
    </div>
    <div id="sessions-list"></div>
    <div id="sessions-empty" class="hidden">No saved conversations. Use <code>/save &lt;name&gt;</code> to save one.</div>
  </div>
  </div>
  <div id="bg-agents-panel" class="hidden">
    <div id="bg-agents-header">
      <span>Background Agents</span>
      <span id="bg-agents-count"></span>
    </div>
    <div id="bg-agents-list"></div>
  </div>
  <div id="batch-progress-panel" class="hidden">
    <div id="batch-progress-header">
      <span id="batch-progress-title"></span>
      <span id="batch-progress-count"></span>
    </div>
    <div id="batch-progress-task"></div>
    <div id="batch-progress-list"></div>
  </div>
  <div id="messages" role="log" aria-live="polite"></div>
  <button id="scroll-to-bottom" class="hidden" data-tooltip="Scroll to bottom" aria-label="Scroll to bottom">&#8595;</button>
  <div id="agent-progress" class="hidden">
    <span id="progress-step"></span>
    <span id="progress-time"></span>
    <span id="progress-tokens"></span>
    <button id="progress-stop" class="progress-stop-btn" title="Stop agent" aria-label="Stop agent">&#9632; Stop</button>
  </div>
  <div id="stream-stats" class="hidden"></div>
  <div id="install-progress" class="hidden">
    <span id="install-text">Installing...</span>
    <div id="install-bar-wrap"><div id="install-bar" class="indeterminate"></div></div>
    <button id="cancel-install">Cancel</button>
  </div>
  <div id="active-file-bar" class="hidden" aria-label="Active editor file">
    <span id="active-file-icon">&#128196;</span>
    <span id="active-file-name"></span>
    <button id="active-file-toggle" type="button"></button>
  </div>
  <div id="file-attachment" class="hidden">
    <span id="file-attachment-name"></span>
    <button id="remove-attachment">&times;</button>
  </div>
  <div id="image-preview" class="hidden"></div>
  <div id="slash-autocomplete" class="hidden" role="listbox" aria-label="Slash commands"></div>
  <div id="at-autocomplete" class="hidden" role="listbox" aria-label="File mentions"></div>
  <div id="resume-strip" class="hidden" role="region" aria-label="Resume available"></div>
  <div id="regen-bar" class="hidden" role="region" aria-label="Regenerate selection">
    <span id="regen-bar-label">↻ Regenerate selection</span>
    <input id="regen-instruction" type="text" placeholder="How should it change? (optional)" autocomplete="off" />
    <button id="regen-submit-btn">Regenerate</button>
    <button id="regen-dismiss-btn" title="Dismiss" aria-label="Dismiss">&times;</button>
  </div>
  <div id="steer-queue-strip" class="hidden" role="region" aria-label="Queued steers"></div>
  <div id="auto-mode-strip" class="hidden" role="region" aria-label="Auto Mode progress"></div>
  <div id="context-bar-wrap" class="hidden" title="" aria-label="Context window usage"><div id="context-bar"></div></div>
  <div id="input-area">
    <button id="attach-btn" data-tooltip="Attach file" aria-label="Attach file">&#128206;</button>
    <button id="mic-btn" class="hidden" data-tooltip="Voice input" aria-label="Start voice recording">&#127908;</button>
    <textarea id="input" rows="1" placeholder="Ask SideCar…"></textarea>
    <button id="send">Send</button>
  </div>

  <script nonce="${nonce}">window.__mermaidSrc = ${mermaidUri ? `"${mermaidUri}"` : 'null'}; window.__mermaidEnabled = ${mermaidEnabled}; window.__backendProfiles = ${backendProfilesJson}; window.__activeBackendProfileId = ${activeProfileId ? `"${activeProfileId}"` : 'null'};</script>
  <!-- Load helper modules before chat.js so window.SideCar.* is populated. -->
  <script nonce="${nonce}" src="${githubCardsUri}"></script>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
}
