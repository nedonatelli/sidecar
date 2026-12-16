import { describe, it, expect, vi, beforeEach } from 'vitest';
import { SessionManager } from './sessions.js';
import type { Memento } from 'vscode';
import type { ChatMessage } from '../ollama/types.js';

function createMockMemento(): Memento {
  const store = new Map<string, unknown>();
  return {
    get: vi.fn((key: string, defaultValue?: unknown) => store.get(key) ?? defaultValue),
    update: vi.fn((key: string, value: unknown) => {
      store.set(key, value);
      return Promise.resolve();
    }),
    keys: vi.fn(() => [...store.keys()]),
    setKeysForSync: vi.fn(),
  } as unknown as Memento;
}

describe('SessionManager', () => {
  let memento: Memento;
  let manager: SessionManager;

  beforeEach(() => {
    memento = createMockMemento();
    manager = new SessionManager(memento);
  });

  it('list returns empty array initially', () => {
    expect(manager.list()).toEqual([]);
  });

  it('save creates a session and persists it', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hi there' },
    ];
    const session = manager.save('Test Chat', messages);

    expect(session.id).toMatch(/^session_\d+_\d+$/);
    expect(session.name).toBe('Test Chat');
    expect(session.messages).toHaveLength(2);
    expect(session.createdAt).toBeGreaterThan(0);
    expect(session.updatedAt).toBeGreaterThan(0);
  });

  it('save preserves tool_use and tool_result blocks', () => {
    const messages: ChatMessage[] = [
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Let me read that' },
          { type: 'tool_use', id: 'tc1', name: 'read_file', input: { path: 'app.ts' } },
        ],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'tc1', content: 'file contents' }],
      },
    ];
    const session = manager.save('Tool Chat', messages);

    // Assistant message should have both blocks preserved
    const assistantContent = session.messages[0].content;
    expect(Array.isArray(assistantContent)).toBe(true);
    const blocks = assistantContent as Array<{ type: string }>;
    expect(blocks.some((b) => b.type === 'tool_use')).toBe(true);
    expect(blocks.some((b) => b.type === 'text')).toBe(true);

    // User message with tool_result should be preserved
    const userContent = session.messages[1].content;
    expect(Array.isArray(userContent)).toBe(true);
  });

  it('save strips image blocks', () => {
    const messages: ChatMessage[] = [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'look at this' },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'huge-base64-data' } },
        ],
      },
    ];
    const session = manager.save('Image Chat', messages);

    // Should flatten to just the text since image was stripped
    expect(session.messages[0].content).toBe('look at this');
  });

  it('load retrieves a saved session by id', () => {
    const messages: ChatMessage[] = [{ role: 'user', content: 'test' }];
    const saved = manager.save('Find Me', messages);

    const loaded = manager.load(saved.id);
    expect(loaded).toBeDefined();
    expect(loaded!.name).toBe('Find Me');
    expect(loaded!.messages).toHaveLength(1);
  });

  it('load returns undefined for unknown id', () => {
    expect(manager.load('nonexistent')).toBeUndefined();
  });

  it('update modifies an existing session', () => {
    const messages: ChatMessage[] = [{ role: 'user', content: 'first' }];
    const saved = manager.save('Updatable', messages);

    const newMessages: ChatMessage[] = [
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'response' },
      { role: 'user', content: 'second' },
    ];
    const result = manager.update(saved.id, newMessages);
    expect(result).toBe(true);

    const loaded = manager.load(saved.id);
    expect(loaded!.messages).toHaveLength(3);
    expect(loaded!.updatedAt).toBeGreaterThanOrEqual(saved.updatedAt);
  });

  it('update returns false for unknown id', () => {
    expect(manager.update('nonexistent', [])).toBe(false);
  });

  it('update preserves structured content blocks', () => {
    const messages: ChatMessage[] = [{ role: 'user', content: 'init' }];
    const saved = manager.save('Structured', messages);

    const updated: ChatMessage[] = [
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'analyzing...' },
          { type: 'text', text: 'here is my answer' },
        ],
      },
    ];
    manager.update(saved.id, updated);

    const loaded = manager.load(saved.id);
    const content = loaded!.messages[0].content as Array<{ type: string }>;
    expect(Array.isArray(content)).toBe(true);
    expect(content.some((b) => b.type === 'thinking')).toBe(true);
  });

  it('delete removes a session', () => {
    const messages: ChatMessage[] = [{ role: 'user', content: 'ephemeral' }];
    const saved = manager.save('Delete Me', messages);

    manager.delete(saved.id);
    expect(manager.load(saved.id)).toBeUndefined();
    expect(manager.list()).toHaveLength(0);
  });

  it('rename changes the session name and bumps updatedAt', () => {
    const saved = manager.save('Old Name', [{ role: 'user', content: 'hi' }]);
    const result = manager.rename(saved.id, 'New Name');
    expect(result).toBe(true);
    const loaded = manager.load(saved.id);
    expect(loaded!.name).toBe('New Name');
    expect(loaded!.updatedAt).toBeGreaterThanOrEqual(saved.updatedAt);
  });

  it('rename returns false for unknown id', () => {
    expect(manager.rename('nonexistent', 'Whatever')).toBe(false);
  });

  it('delete is a no-op for unknown id', () => {
    manager.save('Keep Me', [{ role: 'user', content: 'stay' }]);
    manager.delete('nonexistent');
    expect(manager.list()).toHaveLength(1);
  });

  it('saves and lists multiple sessions', () => {
    manager.save('Chat 1', [{ role: 'user', content: 'one' }]);
    manager.save('Chat 2', [{ role: 'user', content: 'two' }]);
    manager.save('Chat 3', [{ role: 'user', content: 'three' }]);

    const all = manager.list();
    expect(all).toHaveLength(3);
    expect(all.map((s) => s.name)).toEqual(['Chat 1', 'Chat 2', 'Chat 3']);
  });

  // ---------------------------------------------------------------------------
  // branch / listChildren
  // ---------------------------------------------------------------------------

  it('branch creates a child session with parentId set', () => {
    const parent = manager.save('Parent', [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'hi' },
    ]);
    const child = manager.branch(parent.id, 'Alt approach', parent.messages);

    expect(child.parentId).toBe(parent.id);
    expect(child.name).toBe('Alt approach');
    expect(child.messages).toHaveLength(2);
    expect(child.id).not.toBe(parent.id);
  });

  it('branch records branchPoint as the parent message count at branch time', () => {
    const msgs: ChatMessage[] = [
      { role: 'user', content: 'q1' },
      { role: 'assistant', content: 'a1' },
    ];
    const parent = manager.save('Parent', msgs);
    const child = manager.branch(parent.id, 'Branch', msgs);

    expect(child.branchPoint).toBe(2);
  });

  it('branch persists the child in the global store', () => {
    const parent = manager.save('P', [{ role: 'user', content: 'x' }]);
    manager.branch(parent.id, 'Child', []);

    expect(manager.list()).toHaveLength(2);
  });

  it('listChildren returns only direct children of the given parent', () => {
    const p1 = manager.save('P1', []);
    const p2 = manager.save('P2', []);
    manager.branch(p1.id, 'C1', []);
    manager.branch(p1.id, 'C2', []);
    manager.branch(p2.id, 'C3', []);

    const children = manager.listChildren(p1.id);
    expect(children).toHaveLength(2);
    expect(children.map((s) => s.id)).not.toContain(p2.id);
  });

  it('listChildren returns empty array when no children exist', () => {
    const p = manager.save('Lone', []);
    expect(manager.listChildren(p.id)).toHaveLength(0);
  });

  it('branch with unknown parentId still creates the child but has undefined branchPoint', () => {
    const child = manager.branch('ghost-id', 'Orphan', []);
    expect(child.parentId).toBe('ghost-id');
    expect(child.branchPoint).toBeUndefined();
  });
});

// #563: every autosave rewrote one array holding every session. Each session
// now has its own key; the old array is migrated once.
describe('SessionManager storage per session', () => {
  it('an update writes that session and the index, not the others', () => {
    const memento = createMockMemento();
    const manager = new SessionManager(memento);
    const a = manager.save('a', [{ role: 'user', content: 'one' }]);
    manager.save('b', [{ role: 'user', content: 'two' }]);
    vi.mocked(memento.update).mockClear();

    manager.update(a.id, [{ role: 'user', content: 'one, edited' }]);

    const keys = vi.mocked(memento.update).mock.calls.map(([k]) => k);
    expect(keys.sort()).toEqual([`sidecar.session.${a.id}`, 'sidecar.sessionIndex'].sort());
    expect(manager.load(a.id)?.messages).toEqual([{ role: 'user', content: 'one, edited' }]);
  });

  it('migrates the old single array once, then removes it', () => {
    const memento = createMockMemento();
    const legacy = [
      { id: 'old1', name: 'first', messages: [{ role: 'user', content: 'hi' }], createdAt: 1, updatedAt: 2 },
      {
        id: 'old2',
        name: 'branch',
        messages: [{ role: 'user', content: 'yo' }],
        createdAt: 3,
        updatedAt: 4,
        parentId: 'old1',
        branchPoint: 1,
      },
    ];
    void memento.update('sidecar.sessions', legacy);

    const manager = new SessionManager(memento);

    expect(manager.list()).toEqual(legacy);
    expect(memento.get('sidecar.sessions')).toBeUndefined();
    expect(memento.get('sidecar.session.old1')).toEqual([{ role: 'user', content: 'hi' }]);
    // A second manager (the Sessions view's) finds nothing left to migrate.
    expect(new SessionManager(memento).list()).toEqual(legacy);
  });

  it('keeps an index a second window already migrated, adding only what it lacks', () => {
    const memento = createMockMemento();
    const manager = new SessionManager(memento);
    const kept = manager.save('kept', [{ role: 'user', content: 'k' }]);
    void memento.update('sidecar.sessions', [
      { id: kept.id, name: 'stale copy', messages: [], createdAt: 0, updatedAt: 0 },
      { id: 'late', name: 'late', messages: [{ role: 'user', content: 'l' }], createdAt: 5, updatedAt: 5 },
    ]);

    const again = new SessionManager(memento);

    expect(again.list().map((s) => [s.id, s.name])).toEqual([
      [kept.id, 'kept'],
      ['late', 'late'],
    ]);
  });

  it('delete removes the session key', () => {
    const memento = createMockMemento();
    const manager = new SessionManager(memento);
    const s = manager.save('x', [{ role: 'user', content: 'x' }]);
    manager.delete(s.id);
    expect(memento.get(`sidecar.session.${s.id}`)).toBeUndefined();
    expect(manager.list()).toEqual([]);
  });
});
