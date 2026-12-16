import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { window, extensions } from 'vscode';

import { suggestCommitMessage } from './commitMessageHelper.js';

function makeRepo(diffResult = 'diff --git a/src/index.ts b/src/index.ts\n+++ updated line') {
  return {
    inputBox: { value: '' },
    diff: vi.fn().mockResolvedValue(diffResult),
  };
}

async function* makeStream(chunks: string[]) {
  for (const text of chunks) {
    yield { type: 'text', text };
  }
}

function makeClient(chunks = ['feat(scope): add feature']) {
  return {
    streamChat: vi.fn().mockImplementation(() => makeStream(chunks)),
  };
}

describe('suggestCommitMessage', () => {
  beforeEach(() => {
    vi.spyOn(window, 'showErrorMessage').mockResolvedValue(undefined as never);
    vi.spyOn(window, 'showInformationMessage').mockResolvedValue(undefined as never);
    vi.spyOn(window, 'withProgress').mockImplementation((async (
      _opts: unknown,
      task: (p: unknown, t: unknown) => Promise<unknown>,
    ) => {
      const token = { onCancellationRequested: vi.fn() };
      return task({}, token);
    }) as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('shows error and returns when the git extension is not installed', async () => {
    vi.mocked(extensions.getExtension).mockReturnValue(undefined);

    await suggestCommitMessage(() => makeClient() as never);

    expect(window.showErrorMessage).toHaveBeenCalledWith('SideCar: git extension not found.');
    expect(window.withProgress).not.toHaveBeenCalled();
  });

  it('shows error and returns when no git repository is open', async () => {
    vi.mocked(extensions.getExtension).mockReturnValue({
      exports: { getAPI: () => ({ repositories: [] }) },
    } as never);

    await suggestCommitMessage(() => makeClient() as never);

    expect(window.showErrorMessage).toHaveBeenCalledWith('SideCar: no git repository found.');
    expect(window.withProgress).not.toHaveBeenCalled();
  });

  it('shows info message and returns when there are no staged changes', async () => {
    const repo = makeRepo('   ');
    vi.mocked(extensions.getExtension).mockReturnValue({
      exports: { getAPI: () => ({ repositories: [repo] }) },
    } as never);

    await suggestCommitMessage(() => makeClient() as never);

    expect(window.showInformationMessage).toHaveBeenCalledWith('SideCar: No staged changes.');
    expect(window.withProgress).not.toHaveBeenCalled();
  });

  it('streams from the client and sets inputBox.value to the trimmed result', async () => {
    const repo = makeRepo();
    vi.mocked(extensions.getExtension).mockReturnValue({
      exports: { getAPI: () => ({ repositories: [repo] }) },
    } as never);
    const client = makeClient(['feat(api): ', 'add retry logic', '  ']);

    await suggestCommitMessage(() => client as never);

    expect(window.withProgress).toHaveBeenCalledOnce();
    expect(client.streamChat).toHaveBeenCalledOnce();
    expect(repo.inputBox.value).toBe('feat(api): add retry logic');
  });

  // #118: the cut was 400 chars -- a few lines of the first file -- so the
  // message described a fraction of the change. It is 8,000 now.
  it('truncates the diff to 8,000 chars in the prompt, and says so', async () => {
    // Distinguishable head vs tail so containment checks are unambiguous
    const diff = 'A'.repeat(8000) + 'B'.repeat(200);
    const repo = makeRepo(diff);
    vi.mocked(extensions.getExtension).mockReturnValue({
      exports: { getAPI: () => ({ repositories: [repo] }) },
    } as never);
    const client = makeClient(['msg']);

    await suggestCommitMessage(() => client as never);

    const [[messages]] = vi.mocked(client.streamChat).mock.calls;
    const promptText = (messages[0].content[0] as { text: string }).text;
    expect(promptText).toContain('A'.repeat(8000));
    expect(promptText).not.toContain('B');
    expect(promptText).toContain('[diff truncated]');
  });

  it('ignores non-text stream events', async () => {
    const repo = makeRepo();
    vi.mocked(extensions.getExtension).mockReturnValue({
      exports: { getAPI: () => ({ repositories: [repo] }) },
    } as never);
    const client = {
      streamChat: vi.fn().mockImplementation(async function* () {
        yield { type: 'thinking', thinking: 'hmm' };
        yield { type: 'text', text: 'fix: correct typo' };
        yield { type: 'tool_use', name: 'noop' };
      }),
    };

    await suggestCommitMessage(() => client as never);

    expect(repo.inputBox.value).toBe('fix: correct typo');
  });

  it('passes the staged diff to repo.diff(true)', async () => {
    const repo = makeRepo();
    vi.mocked(extensions.getExtension).mockReturnValue({
      exports: { getAPI: () => ({ repositories: [repo] }) },
    } as never);

    await suggestCommitMessage(() => makeClient() as never);

    expect(repo.diff).toHaveBeenCalledWith(true);
  });

  // #580: it always used repositories[0], so repo B's scm/title button wrote
  // repo A's message into repo A.
  it('uses the repository whose button was clicked', async () => {
    const a = { ...makeRepo('diff a'), rootUri: { fsPath: '/w/a' } };
    const b = { ...makeRepo('diff b'), rootUri: { fsPath: '/w/b' } };
    vi.mocked(extensions.getExtension).mockReturnValue({
      exports: { getAPI: () => ({ repositories: [a, b] }) },
    } as never);

    await suggestCommitMessage(() => makeClient(['feat: b']) as never, { rootUri: { fsPath: '/w/b' } as never });

    expect(b.diff).toHaveBeenCalledWith(true);
    expect(a.diff).not.toHaveBeenCalled();
    expect(b.inputBox.value).toBe('feat: b');
    expect(a.inputBox.value).toBe('');
  });

  it('leaves the input box alone when the stream fails, and says why', async () => {
    const repo = makeRepo();
    repo.inputBox.value = 'my draft';
    vi.mocked(extensions.getExtension).mockReturnValue({
      exports: { getAPI: () => ({ repositories: [repo] }) },
    } as never);
    const client = {
      streamChat: vi.fn().mockImplementation(async function* () {
        yield { type: 'text', text: 'feat: half' };
        throw new Error('connection reset');
      }),
    };

    await suggestCommitMessage(() => client as never);

    expect(repo.inputBox.value).toBe('my draft');
    expect(window.showErrorMessage).toHaveBeenCalledWith(expect.stringContaining('connection reset'));
  });
});
