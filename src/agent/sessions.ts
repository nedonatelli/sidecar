import type { Memento } from 'vscode';
import type { ChatMessage } from '../ollama/types.js';
import { serializeContent } from '../ollama/types.js';

export interface SavedSession {
  id: string;
  name: string;
  messages: ChatMessage[];
  createdAt: number;
  updatedAt: number;
  /** ID of the parent session this was branched from, if any. */
  parentId?: string;
  /** Index into the parent's message array at the time of branching. */
  branchPoint?: number;
}

/** Before per-session keys: one array holding every session, messages included. Read once to migrate. */
const LEGACY_STORAGE_KEY = 'sidecar.sessions';
/** The sessions' metadata, in save order. Small: no messages. */
const INDEX_KEY = 'sidecar.sessionIndex';
/** One key per session for its messages. */
const sessionKey = (id: string): string => `sidecar.session.${id}`;

type SessionMeta = Omit<SavedSession, 'messages'>;

let _idCounter = 0;
function newSessionId(): string {
  return `session_${Date.now()}_${++_idCounter}`;
}

/**
 * Listeners told after any SessionManager writes. Module-level because the
 * chat and the Sessions view each hold their own manager over the same
 * storage, and the view only refreshed after its own commands -- a save from
 * the chat never appeared (#120).
 */
const changeListeners = new Set<() => void>();

/** Subscribe to session-list changes; returns the unsubscribe function. */
export function onDidChangeSessions(listener: () => void): () => void {
  changeListeners.add(listener);
  return () => changeListeners.delete(listener);
}

const serialize = (messages: ChatMessage[]): ChatMessage[] =>
  messages.map((m) => ({ role: m.role, content: serializeContent(m.content) }));

/**
 * Saved chat sessions in VS Code's global state.
 *
 * Every session used to live in one array under `sidecar.sessions`, so the
 * autosave after every chat turn rewrote every saved session, with no limit on
 * how many there were (#563). Each session's messages now have their own key,
 * and a small index holds the metadata: a turn writes one session and the
 * index. The old array is moved over once, the first time a manager opens it.
 */
export class SessionManager {
  constructor(private globalState: Memento) {
    this.migrateLegacy();
  }

  private migrateLegacy(): void {
    const legacy = this.globalState.get<SavedSession[]>(LEGACY_STORAGE_KEY);
    if (!Array.isArray(legacy)) return;
    // Merge rather than replace, in case an index already exists (a second
    // window that migrated first): sessions it already holds are kept.
    const index = this.index();
    const known = new Set(index.map((m) => m.id));
    for (const session of legacy) {
      if (!session || typeof session.id !== 'string' || known.has(session.id)) continue;
      const { messages, ...meta } = session;
      this.globalState.update(sessionKey(session.id), Array.isArray(messages) ? messages : []);
      index.push(meta);
    }
    this.globalState.update(INDEX_KEY, index);
    this.globalState.update(LEGACY_STORAGE_KEY, undefined);
  }

  private index(): SessionMeta[] {
    return [...this.globalState.get<SessionMeta[]>(INDEX_KEY, [])];
  }

  private writeIndex(index: SessionMeta[]): void {
    this.globalState.update(INDEX_KEY, index);
    for (const listener of changeListeners) listener();
  }

  private messagesOf(id: string): ChatMessage[] {
    return this.globalState.get<ChatMessage[]>(sessionKey(id), []);
  }

  private withMessages(meta: SessionMeta): SavedSession {
    return { ...meta, messages: this.messagesOf(meta.id) };
  }

  save(name: string, messages: ChatMessage[]): SavedSession {
    const now = Date.now();
    const meta: SessionMeta = { id: newSessionId(), name, createdAt: now, updatedAt: now };
    const clean = serialize(messages);
    this.globalState.update(sessionKey(meta.id), clean);
    this.writeIndex([...this.index(), meta]);
    return { ...meta, messages: clean };
  }

  list(): SavedSession[] {
    return this.index().map((m) => this.withMessages(m));
  }

  load(id: string): SavedSession | undefined {
    const meta = this.index().find((s) => s.id === id);
    return meta ? this.withMessages(meta) : undefined;
  }

  /**
   * Update an existing session's messages in place.
   * Returns false if the session was not found.
   */
  update(id: string, messages: ChatMessage[]): boolean {
    const index = this.index();
    const meta = index.find((s) => s.id === id);
    if (!meta) return false;
    this.globalState.update(sessionKey(id), serialize(messages));
    meta.updatedAt = Date.now();
    this.writeIndex(index);
    return true;
  }

  rename(id: string, newName: string): boolean {
    const index = this.index();
    const meta = index.find((s) => s.id === id);
    if (!meta) return false;
    meta.name = newName;
    meta.updatedAt = Date.now();
    this.writeIndex(index);
    return true;
  }

  /**
   * Fork a session at a given message index. The child starts with a copy
   * of messages[0..atMessage] and is linked to the parent via `parentId`.
   * Returns the new child session.
   */
  branch(parentId: string, name: string, messages: ChatMessage[]): SavedSession {
    const index = this.index();
    const parent = index.find((s) => s.id === parentId);
    const now = Date.now();
    const child: SessionMeta = {
      id: newSessionId(),
      name,
      createdAt: now,
      updatedAt: now,
      parentId,
      branchPoint: parent ? this.messagesOf(parentId).length : undefined,
    };
    const clean = serialize(messages);
    this.globalState.update(sessionKey(child.id), clean);
    this.writeIndex([...index, child]);
    return { ...child, messages: clean };
  }

  /** Return all direct children of a session. */
  listChildren(parentId: string): SavedSession[] {
    return this.index()
      .filter((s) => s.parentId === parentId)
      .map((m) => this.withMessages(m));
  }

  delete(id: string): void {
    this.globalState.update(sessionKey(id), undefined);
    this.writeIndex(this.index().filter((s) => s.id !== id));
  }
}
