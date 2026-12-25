// @vitest-environment happy-dom
/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

// The header's Thinking picker (#655). The extension owns the value
// (`sidecar.thinking.effort`) and the choices, and sends `thinkingState`; the
// webview shows the levels it is given and posts `setThinkingLevel` on a pick.

const CHAT_JS = readFileSync(resolve(process.cwd(), 'media/chat.js'), 'utf8');
// The real markup, so the test fails if the picker's accessible attributes go.
const PICKER_HTML = /<label id="thinking-picker"[\s\S]*?<\/label>/.exec(
  readFileSync(resolve(process.cwd(), 'src/webview/chatWebview.ts'), 'utf8'),
)![0];

let posted: any[];
let picker: HTMLElement;
let select: HTMLSelectElement;

function loadWebview(): void {
  document.body.innerHTML = `<div id="chat-actions">${PICKER_HTML}</div>`;
  const realById = document.getElementById.bind(document);
  const byId = new Map<string, HTMLElement>();
  document.getElementById = ((id: string): HTMLElement => {
    const real = realById(id);
    if (real) return real;
    let el = byId.get(id);
    if (!el) {
      el =
        id === 'input' ? document.createElement('textarea') : document.createElement(id === 'send' ? 'button' : 'div');
      el.id = id;
      byId.set(id, el);
      if (id === 'messages') document.body.appendChild(el);
    }
    return el;
  }) as typeof document.getElementById;
  posted = [];
  (globalThis as any).acquireVsCodeApi = () => ({
    postMessage: (m: unknown) => posted.push(m),
    getState: () => ({}),
    setState: () => undefined,
  });
  (window as any).SideCar = { githubCards: { render: () => undefined } };
  (window as any).__mermaidSrc = null;
  (window as any).__mermaidEnabled = false;
  (window as any).__backendProfiles = [];
  (window as any).__activeBackendProfileId = null;
  (globalThis as any).requestAnimationFrame = (cb: (t: number) => void): number => {
    cb(0);
    return 0;
  };
  // eslint-disable-next-line no-new-func
  new Function(CHAT_JS)();
  picker = document.getElementById('thinking-picker') as HTMLElement;
  select = document.getElementById('thinking-level') as HTMLSelectElement;
}

function deliver(data: unknown): void {
  const event = new Event('message') as Event & { data: unknown };
  event.data = data;
  window.dispatchEvent(event);
}

const shown = () => !picker.classList.contains('hidden');
const options = () => Array.from(select.options).map((o) => [o.value, o.textContent]);

describe('header Thinking picker', () => {
  beforeEach(loadWebview);

  it('is a labelled native select with a tooltip', () => {
    expect(select.tagName).toBe('SELECT');
    expect(select.getAttribute('aria-label')).toBe('Thinking level');
    expect(picker.getAttribute('data-tooltip')).toBe('How much the model thinks before answering');
  });

  it('stays hidden until the extension says the backend takes a level', () => {
    expect(shown()).toBe(false);
    deliver({ command: 'thinkingState', thinkingSupported: false, thinkingLevels: [], thinkingLevel: 'default' });
    expect(shown()).toBe(false);
    deliver({
      command: 'thinkingState',
      thinkingSupported: true,
      thinkingLevels: ['default', 'off'],
      thinkingLevel: 'default',
    });
    expect(shown()).toBe(true);
  });

  it('hides again on a backend that takes no level', () => {
    deliver({
      command: 'thinkingState',
      thinkingSupported: true,
      thinkingLevels: ['default', 'off'],
      thinkingLevel: 'default',
    });
    deliver({ command: 'thinkingState', thinkingSupported: false, thinkingLevels: [], thinkingLevel: 'default' });
    expect(shown()).toBe(false);
  });

  it('lists exactly the levels it is sent, with readable labels', () => {
    deliver({
      command: 'thinkingState',
      thinkingSupported: true,
      thinkingLevels: ['default', 'low', 'medium', 'high', 'xhigh'],
      thinkingLevel: 'xhigh',
    });
    expect(options()).toEqual([
      ['default', 'Default'],
      ['low', 'Low'],
      ['medium', 'Medium'],
      ['high', 'High'],
      ['xhigh', 'Extra high'],
    ]);
    expect(select.value).toBe('xhigh');
  });

  it("reflects the setting, including a change made elsewhere, and a new model's levels", () => {
    deliver({
      command: 'thinkingState',
      thinkingSupported: true,
      thinkingLevels: ['default', 'off'],
      thinkingLevel: 'default',
    });
    expect(select.value).toBe('default');
    deliver({
      command: 'thinkingState',
      thinkingSupported: true,
      thinkingLevels: ['default', 'off'],
      thinkingLevel: 'off',
    });
    expect(select.value).toBe('off');
    deliver({
      command: 'thinkingState',
      thinkingSupported: true,
      thinkingLevels: ['default', 'low'],
      thinkingLevel: 'low',
    });
    expect(options().map(([v]) => v)).toEqual(['default', 'low']);
  });

  it('a pick asks the extension to write the setting', () => {
    deliver({
      command: 'thinkingState',
      thinkingSupported: true,
      thinkingLevels: ['default', 'off', 'low'],
      thinkingLevel: 'default',
    });
    select.value = 'low';
    select.dispatchEvent(new Event('change'));
    expect(posted).toContainEqual({ command: 'setThinkingLevel', thinkingLevel: 'low' });
  });
});
