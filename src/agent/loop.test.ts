import { describe, it, expect, vi, onTestFinished } from 'vitest';
import {
  runAgentLoop,
  toolCallParseErrorDetail,
  unofferedToolName,
  isXmlToolCallParseError,
  quotedToolName,
} from './loop.js';
import {
  parseTextToolCalls,
  parseTextToolCallsCleaned,
  stripRepeatedContent,
  isDegenerateText,
} from './loop/textParsing.js';
import { compressMessages } from './loop/compression.js';
import type { ToolDefinition, ChatMessage, StreamEvent } from '../ollama/types.js';
import type { SideCarClient } from '../ollama/client.js';
import type { AgentCallbacks, AgentOptions } from './loop.js';
import type { PolicyHook } from './loop/policyHook.js';
import { SteerQueue } from './steerQueue.js';
import { MAX_THINKING_ONLY_REPROMPTS } from './loop/streamTurn.js';

// Mock getToolDefinitions to avoid workspace API calls in tests. The catalog
// is empty unless a test sets `catalog.tools` (and clears it after).
const catalog = vi.hoisted(() => ({ tools: [] as ToolDefinition[] }));
vi.mock('./tools.js', () => ({
  getToolDefinitions: () => catalog.tools,
  getToolDefinitionsForTier: () => catalog.tools,
  getDiagnostics: async () => 'No diagnostics',
}));

const MOCK_TOOLS: ToolDefinition[] = [
  {
    name: 'read_file',
    description: 'Read a file',
    input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
  {
    name: 'write_file',
    description: 'Write a file',
    input_schema: {
      type: 'object',
      properties: { path: { type: 'string' }, content: { type: 'string' } },
      required: ['path', 'content'],
    },
  },
  {
    name: 'grep',
    description: 'Search',
    input_schema: { type: 'object', properties: { pattern: { type: 'string' } }, required: ['pattern'] },
  },
  {
    name: 'run_command',
    description: 'Run cmd',
    input_schema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
  },
];

// ---------------------------------------------------------------------------
// parseTextToolCalls — unit tests
// ---------------------------------------------------------------------------
describe('parseTextToolCalls', () => {
  describe('Pattern 1: <function=name><parameter=key>value</parameter></function>', () => {
    it('parses a single function call', () => {
      const text = `Let me read that file.\n<function=read_file>\n<parameter=path>package.json</parameter>\n</function>`;
      const results = parseTextToolCalls(text, MOCK_TOOLS);
      expect(results).toHaveLength(1);
      expect(results[0].name).toBe('read_file');
      expect(results[0].input).toEqual({ path: 'package.json' });
      expect(results[0].type).toBe('tool_use');
      expect(results[0].id).toMatch(/^text_tc_/);
    });

    it('parses multiple parameters', () => {
      const text = `<function=write_file>\n<parameter=path>src/index.ts</parameter>\n<parameter=content>console.log("hello")</parameter>\n</function>`;
      const results = parseTextToolCalls(text, MOCK_TOOLS);
      expect(results).toHaveLength(1);
      expect(results[0].input).toEqual({ path: 'src/index.ts', content: 'console.log("hello")' });
    });

    it('parses multiple function calls in same text', () => {
      const text = `<function=read_file>\n<parameter=path>a.ts</parameter>\n</function>\nSome text\n<function=read_file>\n<parameter=path>b.ts</parameter>\n</function>`;
      const results = parseTextToolCalls(text, MOCK_TOOLS);
      expect(results).toHaveLength(2);
      expect(results[0].input.path).toBe('a.ts');
      expect(results[1].input.path).toBe('b.ts');
      expect(results[0].id).not.toBe(results[1].id);
    });

    it('ignores function calls with unknown tool names', () => {
      const text = `<function=unknown_tool>\n<parameter=foo>bar</parameter>\n</function>`;
      const results = parseTextToolCalls(text, MOCK_TOOLS);
      expect(results).toHaveLength(0);
    });

    it('trims parameter values', () => {
      const text = `<function=read_file>\n<parameter=path>  src/app.ts  </parameter>\n</function>`;
      const results = parseTextToolCalls(text, MOCK_TOOLS);
      expect(results[0].input.path).toBe('src/app.ts');
    });
  });

  describe('Pattern 2: <tool_call>JSON</tool_call>', () => {
    it('parses a tool_call block with name and arguments', () => {
      const text = `I'll search for that.\n<tool_call>\n{"name": "grep", "arguments": {"pattern": "TODO"}}\n</tool_call>`;
      const results = parseTextToolCalls(text, MOCK_TOOLS);
      expect(results).toHaveLength(1);
      expect(results[0].name).toBe('grep');
      expect(results[0].input).toEqual({ pattern: 'TODO' });
    });

    it('parses nested function.name / function.arguments format', () => {
      const text = `<tool_call>\n{"function": {"name": "read_file", "arguments": {"path": "index.ts"}}}\n</tool_call>`;
      const results = parseTextToolCalls(text, MOCK_TOOLS);
      expect(results).toHaveLength(1);
      expect(results[0].name).toBe('read_file');
      expect(results[0].input).toEqual({ path: 'index.ts' });
    });

    it('handles stringified arguments', () => {
      const text = `<tool_call>\n{"name": "grep", "arguments": "{\\"pattern\\": \\"fixme\\"}"}\n</tool_call>`;
      const results = parseTextToolCalls(text, MOCK_TOOLS);
      expect(results).toHaveLength(1);
      expect(results[0].input).toEqual({ pattern: 'fixme' });
    });

    it('skips malformed JSON inside tool_call', () => {
      const text = `<tool_call>\nnot valid json\n</tool_call>`;
      const results = parseTextToolCalls(text, MOCK_TOOLS);
      expect(results).toHaveLength(0);
    });

    it('skips tool_call with unknown tool name', () => {
      const text = `<tool_call>\n{"name": "destroy_world", "arguments": {}}\n</tool_call>`;
      const results = parseTextToolCalls(text, MOCK_TOOLS);
      expect(results).toHaveLength(0);
    });
  });

  describe('Pattern 3: JSON in code fence', () => {
    it('parses a json code fence with name and arguments', () => {
      const text = 'Here\'s the call:\n```json\n{"name": "run_command", "arguments": {"command": "npm test"}}\n```';
      const results = parseTextToolCalls(text, MOCK_TOOLS);
      expect(results).toHaveLength(1);
      expect(results[0].name).toBe('run_command');
      expect(results[0].input).toEqual({ command: 'npm test' });
    });

    it('parses a bare code fence (no json label)', () => {
      const text = '```\n{"name": "read_file", "parameters": {"path": "README.md"}}\n```';
      const results = parseTextToolCalls(text, MOCK_TOOLS);
      expect(results).toHaveLength(1);
      expect(results[0].input).toEqual({ path: 'README.md' });
    });

    it('ignores code fences with non-tool JSON', () => {
      const text = '```json\n{"version": "1.0", "description": "a config file"}\n```';
      const results = parseTextToolCalls(text, MOCK_TOOLS);
      expect(results).toHaveLength(0);
    });
  });

  describe('priority ordering', () => {
    it('prefers Pattern 1 over Pattern 2 when both present', () => {
      const text = `<function=read_file>\n<parameter=path>a.ts</parameter>\n</function>\n<tool_call>\n{"name": "grep", "arguments": {"pattern": "x"}}\n</tool_call>`;
      const results = parseTextToolCalls(text, MOCK_TOOLS);
      // Pattern 1 matches first and returns early
      expect(results).toHaveLength(1);
      expect(results[0].name).toBe('read_file');
    });
  });

  describe('Pattern 4: bare JSON (llama3.2 live-failure regressions)', () => {
    it('parses a bare-JSON call with "parameters" args at line start', () => {
      const text =
        'I will proceed with that task.\n\n{"name": "run_command", "parameters": {"command": "grep -c \\"ERROR\\" data/big.log"}}';
      const results = parseTextToolCalls(text, MOCK_TOOLS);
      expect(results).toHaveLength(1);
      expect(results[0].name).toBe('run_command');
      expect(results[0].input).toEqual({ command: 'grep -c "ERROR" data/big.log' });
    });

    it('parses concatenated back-to-back JSON calls (}}{" fusion)', () => {
      const text =
        'Proceeding.\n\n{"name": "run_command", "parameters": {"command": "wc -l data/big.log"}}{"name": "write_file", "parameters": {"path": "out/f4.md", "content": "mm05-delta"}}';
      const results = parseTextToolCalls(text, MOCK_TOOLS);
      expect(results).toHaveLength(2);
      expect(results.map((r) => r.name)).toEqual(['run_command', 'write_file']);
      expect(results[1].input).toEqual({ path: 'out/f4.md', content: 'mm05-delta' });
    });

    it('accepts a foreign-but-aliasable name (create_file) so the executor can alias it', () => {
      // The exact final turn that ended a live run with the work undone.
      const text = '{"name": "create_file", "parameters": {"content":"mm05-delta","path":"out/f4.md"}}';
      const results = parseTextToolCalls(text, MOCK_TOOLS);
      expect(results).toHaveLength(1);
      // Alias name preserved — the executor resolves it and discloses the canonical name.
      expect(results[0].name).toBe('create_file');
      expect(results[0].input).toEqual({ content: 'mm05-delta', path: 'out/f4.md' });
    });

    it('still rejects unknown, non-aliasable names', () => {
      const text = '{"name": "summon_daemon", "parameters": {"x": 1}}';
      expect(parseTextToolCalls(text, MOCK_TOOLS)).toHaveLength(0);
    });
  });

  describe('parseTextToolCallsCleaned (call syntax excised from stored text)', () => {
    it('removes the dispatched bare-JSON call from the text', () => {
      const text =
        'I will use list_directory to find the paths.\n{"name": "list_directory", "parameters": {"path": "scratch"}}';
      const { calls, cleanedText } = parseTextToolCallsCleaned(text, MOCK_TOOLS);
      expect(calls.map((c) => c.name)).toEqual([]);
      // list_directory is not in MOCK_TOOLS — nothing dispatched, text untouched.
      expect(cleanedText).toBe(text);
    });

    it('excises dispatched calls (incl. fused) and keeps surrounding prose', () => {
      const text =
        'Creating files now.\n\n{"name": "run_command", "parameters": {"command": "ls"}}{"name": "write_file", "parameters": {"path": "a.md", "content": "x"}}\n\nDone soon.';
      const { calls, cleanedText } = parseTextToolCallsCleaned(text, MOCK_TOOLS);
      expect(calls.map((c) => c.name)).toEqual(['run_command', 'write_file']);
      expect(cleanedText).toContain('Creating files now.');
      expect(cleanedText).toContain('Done soon.');
      expect(cleanedText).not.toContain('"name"');
    });

    it('keeps malformed-call text intact for the repair layer to see', () => {
      const text = '<tool_call>\n{"name": "grep", broken json\n</tool_call>';
      const { cleanedText } = parseTextToolCallsCleaned(text, MOCK_TOOLS);
      expect(cleanedText).toContain('broken json');
    });
  });

  describe('isDegenerateText', () => {
    // #108: a Markdown rule or table border repeats an 8-char punctuation chunk
    // ten times and is not a sampler loop.
    it('does not flag an 80-character rule line or a table border', () => {
      expect(isDegenerateText('Results\n' + '-'.repeat(80) + '\n' + '='.repeat(100))).toBe(false);
      expect(isDegenerateText('|' + '--------|'.repeat(12))).toBe(false);
    });

    it('still flags a repeated word chunk', () => {
      expect(isDegenerateText('token123'.repeat(12))).toBe(true);
    });

    it('flags a stream of reserved special-token literals (llama3.2 live failure)', () => {
      const text = Array.from({ length: 20 }, (_, i) => `<|reserved_special_token_${1043 + i}|>`).join('|');
      expect(isDegenerateText(text)).toBe(true);
    });

    it('flags a consecutive substring loop', () => {
      expect(isDegenerateText('answer: ' + 'k4q9alpha'.repeat(30))).toBe(true);
    });

    it('does not flag normal prose or answers mentioning one special token', () => {
      expect(isDegenerateText('The file was created successfully with the code k4q9-alpha.')).toBe(false);
      expect(isDegenerateText('Ollama uses <|endoftext|> as a stop token.')).toBe(false);
    });

    it('does not flag repetitive content inside code fences', () => {
      const text = 'Here is the data file:\n```\n' + 'AAAAAAAAAA'.repeat(50) + '\n```\nDone.';
      expect(isDegenerateText(text)).toBe(false);
    });
  });

  describe('edge cases', () => {
    it('returns empty array for plain text with no tool calls', () => {
      const text = 'This is just a normal response with no tool calls at all.';
      const results = parseTextToolCalls(text, MOCK_TOOLS);
      expect(results).toHaveLength(0);
    });

    it('returns empty array for empty string', () => {
      expect(parseTextToolCalls('', MOCK_TOOLS)).toHaveLength(0);
    });

    it('returns empty array when tools list is empty', () => {
      const text = `<function=read_file>\n<parameter=path>a.ts</parameter>\n</function>`;
      expect(parseTextToolCalls(text, [])).toHaveLength(0);
    });
  });
});

// ---------------------------------------------------------------------------
// compressMessages — unit tests
// ---------------------------------------------------------------------------
describe('compressMessages', () => {
  it('truncates long tool_result blocks outside the last 2 messages', () => {
    const longContent = 'x'.repeat(1500);
    const messages: ChatMessage[] = [
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tc1', content: longContent }] },
      { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
      { role: 'user', content: 'msg3' },
      { role: 'assistant', content: 'msg4' },
      { role: 'user', content: 'msg5' },
      { role: 'assistant', content: 'msg6' },
    ];

    const freed = compressMessages(messages);
    expect(freed).toBeGreaterThan(0);

    const compressed = messages[0].content as Array<{ type: string; content: string }>;
    expect(compressed[0].content).toContain('...'); // The compression adds ellipsis
    expect(compressed[0].content.length).toBeLessThan(longContent.length);
  });

  it('does not touch messages in the last 2', () => {
    const longContent = 'x'.repeat(1500);
    const messages: ChatMessage[] = [
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tc1', content: longContent }] },
      { role: 'assistant', content: 'msg2' },
    ];

    const freed = compressMessages(messages);
    expect(freed).toBe(0);
  });

  it('leaves short tool_result blocks unchanged', () => {
    const shortContent = 'short';
    const messages: ChatMessage[] = [
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tc1', content: shortContent }] },
      { role: 'assistant', content: 'a' },
      { role: 'user', content: 'b' },
      { role: 'assistant', content: 'c' },
      { role: 'user', content: 'd' },
      { role: 'assistant', content: 'e' },
    ];

    const freed = compressMessages(messages);
    expect(freed).toBe(0);
  });

  it('handles string content messages gracefully', () => {
    const messages: ChatMessage[] = [
      { role: 'user', content: 'just a string' },
      { role: 'assistant', content: 'reply' },
      { role: 'user', content: 'q2' },
      { role: 'assistant', content: 'a2' },
      { role: 'user', content: 'q3' },
    ];

    const freed = compressMessages(messages);
    expect(freed).toBe(0);
  });

  it('compresses more aggressively for older messages', () => {
    const longContent = 'x'.repeat(2000);
    const messages: ChatMessage[] = [];
    // Create 12 messages so the first one is far from the end
    for (let i = 0; i < 10; i++) {
      messages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: `tc${i}`, content: longContent }] });
      messages.push({ role: 'assistant', content: 'ok' });
    }

    compressMessages(messages);

    // First message (distFromEnd = 19) should be heavily compressed (maxLen=200)
    const first = messages[0].content as Array<{ type: string; content: string }>;
    expect(first[0].content.length).toBeLessThan(250);

    // Messages near the end (last 2) should be untouched
    const nearEnd = messages[messages.length - 2].content as Array<{ type: string; content: string }>;
    expect(nearEnd[0].content.length).toBe(2000);
  });

  it('drops thinking blocks from old messages (distFromEnd >= 8)', () => {
    const messages: ChatMessage[] = [];
    for (let i = 0; i < 6; i++) {
      messages.push({
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'long reasoning '.repeat(20) },
          { type: 'text', text: 'answer' },
        ],
      });
      messages.push({ role: 'user', content: 'next' });
    }

    compressMessages(messages);

    // First assistant message (distFromEnd = 11) should have thinking dropped
    const first = messages[0].content as Array<{ type: string }>;
    const hasThinking = first.some((b) => b.type === 'thinking');
    expect(hasThinking).toBe(false);

    // Last assistant message (distFromEnd = 1) should keep thinking
    const last = messages[messages.length - 2].content as Array<{ type: string }>;
    const lastHasThinking = last.some((b) => b.type === 'thinking');
    expect(lastHasThinking).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// stripRepeatedContent — unit tests
// ---------------------------------------------------------------------------
describe('stripRepeatedContent', () => {
  it('strips text that appears in a previous assistant message', () => {
    const repeated = 'A'.repeat(250);
    const messages: ChatMessage[] = [{ role: 'assistant', content: `Here is the summary:\n\n${repeated}\n\nDone.` }];
    const text = `Let me continue.\n\n${repeated}\n\nNew content here.`;
    const result = stripRepeatedContent(text, messages);
    expect(result).not.toContain(repeated);
    expect(result).toContain('New content here');
  });

  it('does not strip short repeated content (under 200 chars)', () => {
    const short = 'A'.repeat(100);
    const messages: ChatMessage[] = [{ role: 'assistant', content: short }];
    const text = `Intro ${short} outro`;
    const result = stripRepeatedContent(text, messages);
    expect(result).toContain(short);
  });

  it('does not strip content inside code blocks', () => {
    const repeated = 'B'.repeat(250);
    const messages: ChatMessage[] = [{ role: 'assistant', content: repeated }];
    const text = '```\n' + repeated + '\n```';
    const result = stripRepeatedContent(text, messages);
    expect(result).toContain(repeated);
  });

  it('returns text unchanged when no previous messages', () => {
    const text = 'Hello world';
    const result = stripRepeatedContent(text, []);
    expect(result).toBe(text);
  });

  it('handles content block arrays in previous messages', () => {
    const repeated = 'C'.repeat(250);
    const messages: ChatMessage[] = [{ role: 'assistant', content: [{ type: 'text', text: repeated }] }];
    const text = `Preamble.\n\n${repeated}\n\nAfterword.`;
    const result = stripRepeatedContent(text, messages);
    expect(result).not.toContain(repeated);
    expect(result).toContain('Preamble');
    expect(result).toContain('Afterword');
  });

  it('ignores user messages', () => {
    const repeated = 'D'.repeat(250);
    const messages: ChatMessage[] = [{ role: 'user', content: repeated }];
    const text = repeated;
    const result = stripRepeatedContent(text, messages);
    // User messages are skipped — content should remain
    expect(result).toContain(repeated);
  });
});

// ---------------------------------------------------------------------------
// runAgentLoop — timeout and error path tests
// ---------------------------------------------------------------------------
describe('runAgentLoop', () => {
  function makeCallbacks(): AgentCallbacks & { texts: string[] } {
    const texts: string[] = [];
    return {
      texts,
      onText: (t: string) => texts.push(t),
      onToolCall: () => {},
      onToolResult: () => {},
      onDone: () => {},
    };
  }

  function makeMockClient(generator: () => AsyncGenerator<StreamEvent>): SideCarClient {
    return {
      streamChat: generator,
      getSystemPrompt: () => '',
      // Phase 4b.2 wiring: loop.ts calls getRouter() before each turn.
      // Tests that don't exercise routing return null to take the
      // no-op branch.
      getRouter: () => null,
    } as unknown as SideCarClient;
  }

  it('times out when model never responds', async () => {
    // Generator that hangs forever
    async function* hanging(): AsyncGenerator<StreamEvent> {
      await new Promise(() => {}); // never resolves
      yield { type: 'text', text: 'unreachable' };
    }

    const cb = makeCallbacks();
    const ac = new AbortController();

    // Use a very short timeout (1 second)
    vi.spyOn(await import('../config/settings.js'), 'getConfig').mockReturnValue({
      requestTimeout: 1,
      agentMaxIterations: 25,
      agentMaxTokens: 100000,
      autoFixOnFailure: false,
      autoFixMaxRetries: 3,
    } as ReturnType<typeof import('../config/settings.js').getConfig>);

    const messages: ChatMessage[] = [{ role: 'user', content: 'hello' }];
    const result = await runAgentLoop(makeMockClient(hanging), messages, cb, ac.signal);

    expect(cb.texts.some((t) => t.includes('timed out'))).toBe(true);
    expect(result.length).toBeGreaterThanOrEqual(1);

    vi.restoreAllMocks();
  }, 10_000);

  it('completes normally when model responds within timeout', async () => {
    async function* responding(): AsyncGenerator<StreamEvent> {
      yield { type: 'text', text: 'Hello!' };
      yield { type: 'stop', stopReason: 'end_turn' };
    }

    const cb = makeCallbacks();
    const ac = new AbortController();

    vi.spyOn(await import('../config/settings.js'), 'getConfig').mockReturnValue({
      requestTimeout: 30,
      agentMaxIterations: 25,
      agentMaxTokens: 100000,
      autoFixOnFailure: false,
      autoFixMaxRetries: 3,
    } as ReturnType<typeof import('../config/settings.js').getConfig>);

    const messages: ChatMessage[] = [{ role: 'user', content: 'hello' }];
    await runAgentLoop(makeMockClient(responding), messages, cb, ac.signal);

    expect(cb.texts).toContain('Hello!');

    vi.restoreAllMocks();
  });

  it('retries the turn on a transient network drop and recovers (does not zero the run)', async () => {
    // A flaky remote endpoint (e.g. a cloud box over an unstable link): the
    // first request throws Node fetch's opaque "fetch failed" mid-stream; the
    // retry succeeds. The run must recover instead of dying with an empty result.
    let calls = 0;
    async function* flaky(): AsyncGenerator<StreamEvent> {
      calls++;
      if (calls === 1) {
        throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNRESET' } });
      }
      yield { type: 'text', text: 'Recovered!' };
      yield { type: 'stop', stopReason: 'end_turn' };
    }

    const cb = makeCallbacks();
    vi.spyOn(await import('../config/settings.js'), 'getConfig').mockReturnValue({
      requestTimeout: 30,
      agentMaxIterations: 25,
      agentMaxTokens: 100000,
      autoFixOnFailure: false,
      autoFixMaxRetries: 3,
    } as ReturnType<typeof import('../config/settings.js').getConfig>);

    await runAgentLoop(makeMockClient(flaky), [{ role: 'user', content: 'hi' }], cb, new AbortController().signal);

    expect(calls).toBeGreaterThanOrEqual(2); // the turn was re-issued
    expect(cb.texts.join('')).toContain('Recovered!'); // and produced its answer
    expect(cb.texts.join('')).toContain('Network hiccup'); // with a user-visible retry notice

    vi.restoreAllMocks();
  }, 15_000);

  // Ollama parses native tool calls server-side. A `\(` escape in the model's
  // arguments ended the stream with "invalid character '(' in string escape
  // code", and that one malformed call ended the whole run. Found by the smoke
  // eval (fix-simple-bug, ministral-3).
  it('re-asks the model when the backend could not parse its tool call, telling it why', async () => {
    let calls = 0;
    const seen: string[] = [];
    async function* parseFailsOnce(...args: unknown[]): AsyncGenerator<StreamEvent> {
      calls++;
      seen.push(JSON.stringify(args[0]));
      if (calls === 1) throw new Error("Ollama error: invalid character '(' in string escape code");
      yield { type: 'text', text: 'Recovered!' };
      yield { type: 'stop', stopReason: 'end_turn' };
    }
    const cb = makeCallbacks();
    vi.spyOn(await import('../config/settings.js'), 'getConfig').mockReturnValue({
      requestTimeout: 30,
      agentMaxIterations: 25,
      agentMaxTokens: 100000,
      autoFixOnFailure: false,
      autoFixMaxRetries: 3,
    } as ReturnType<typeof import('../config/settings.js').getConfig>);

    await runAgentLoop(
      makeMockClient(parseFailsOnce),
      [{ role: 'user', content: 'fix the bug' }],
      cb,
      new AbortController().signal,
    );

    expect(calls).toBe(2);
    expect(cb.texts.join('')).toContain('Recovered!');
    expect(cb.texts.join('')).toContain('could not be parsed');
    // The retry carried the reason, so the model is not asked the same thing twice.
    expect(seen[0]).not.toContain('Tool call not parsed');
    expect(seen[1]).toContain('Tool call not parsed');
    expect(seen[1]).toContain('string escape code');
    vi.restoreAllMocks();
  });

  // #486: ministral-3 called web_search, which the SWE catalog removes, and
  // Ollama ended the stream with "tool 'web_search' not found" -- 3 of 50 runs.
  it('re-asks the model when the backend rejects a call to a tool that was not offered', async () => {
    let calls = 0;
    const seen: string[] = [];
    async function* unofferedOnce(...args: unknown[]): AsyncGenerator<StreamEvent> {
      calls++;
      seen.push(JSON.stringify(args[0]));
      if (calls === 1) throw new Error("Ollama error: tool 'web_search' not found");
      yield { type: 'text', text: 'Recovered!' };
      yield { type: 'stop', stopReason: 'end_turn' };
    }
    const cb = makeCallbacks();
    vi.spyOn(await import('../config/settings.js'), 'getConfig').mockReturnValue({
      requestTimeout: 30,
      agentMaxIterations: 25,
      agentMaxTokens: 100000,
      autoFixOnFailure: false,
      autoFixMaxRetries: 3,
    } as ReturnType<typeof import('../config/settings.js').getConfig>);

    await runAgentLoop(
      makeMockClient(unofferedOnce),
      [{ role: 'user', content: 'fix the bug' }],
      cb,
      new AbortController().signal,
    );

    expect(calls).toBe(2);
    expect(cb.texts.join('')).toContain('Recovered!');
    expect(cb.texts.join('')).toContain("called 'web_search', which this session does not offer");
    expect(seen[0]).not.toContain('Tool not available');
    expect(seen[1]).toContain('[Tool not available]');
    expect(seen[1]).toContain('`web_search`');
    vi.restoreAllMocks();
  });

  // #501: Ollama's XML tool-call parser (qwen3-coder, nemotron-3.5-lightning)
  // fails with its own messages; those ended 7 Lite-300 runs un-retried.
  async function runWithFirstTurnError(message: string): Promise<{ calls: number; seen: string[]; text: string }> {
    let calls = 0;
    const seen: string[] = [];
    async function* failsOnce(...args: unknown[]): AsyncGenerator<StreamEvent> {
      calls++;
      seen.push(JSON.stringify(args[0]));
      if (calls === 1) throw new Error(message);
      yield { type: 'text', text: 'Recovered!' };
      yield { type: 'stop', stopReason: 'end_turn' };
    }
    const cb = makeCallbacks();
    vi.spyOn(await import('../config/settings.js'), 'getConfig').mockReturnValue({
      requestTimeout: 30,
      agentMaxIterations: 25,
      agentMaxTokens: 100000,
      autoFixOnFailure: false,
      autoFixMaxRetries: 3,
    } as ReturnType<typeof import('../config/settings.js').getConfig>);
    await runAgentLoop(
      makeMockClient(failsOnce),
      [{ role: 'user', content: 'fix the bug' }],
      cb,
      new AbortController().signal,
    );
    vi.restoreAllMocks();
    return { calls, seen, text: cb.texts.join('') };
  }

  it('re-asks after an XML tool-call parse error, without JSON escaping advice', async () => {
    const { calls, seen, text } = await runWithFirstTurnError(
      'Ollama error: expected element type <function> but have <parameter>',
    );
    expect(calls).toBe(2);
    expect(text).toContain('Recovered!');
    expect(seen[1]).toContain('[Tool call not parsed]');
    expect(seen[1]).toContain('expected element type <function> but have <parameter>');
    expect(seen[1]).toContain('close each <parameter> before you close its <function>');
    expect(seen[1]).not.toContain('valid JSON');
    expect(seen[1]).not.toContain('valid escapes');
  });

  it('re-asks when the model wrote prose where the tool name goes, and says so', async () => {
    const { calls, seen } = await runWithFirstTurnError(
      "Ollama error: tool 'Let's look at the template files to understand how the `app_list` context is used:[TOOL_CALLS]read_file' not found",
    );
    expect(calls).toBe(2);
    expect(seen[1]).toContain('put text where a tool name belongs');
    expect(seen[1]).not.toContain('[Tool not available]');
    // The quoted name is cut at 80 characters.
    expect(seen[1]).toContain('…');
    expect(seen[1]).not.toContain('[TOOL_CALLS]read_file');
  });

  // #674: Ollama's tool-call parser ends the stream with a bare EOF when the
  // output stops partway through what it took for a call; the backend reports
  // that as the message below once the model has produced output.
  it('re-asks after a tool call cut off at EOF, saying where markup belongs', async () => {
    const { calls, seen, text } = await runWithFirstTurnError(
      'Ollama error: EOF: the output stopped partway through a tool call (tool call parsing failed)',
    );
    expect(calls).toBe(2);
    expect(text).toContain('Recovered!');
    expect(seen[1]).toContain('stopped partway through what the backend took for a tool call');
    expect(seen[1]).toContain('inside a file you write or a command you run');
    expect(seen[1]).not.toContain('valid JSON');
  });

  it('does not re-ask a bare EOF, which comes before any output', async () => {
    let calls = 0;
    async function* bareEof(): AsyncGenerator<StreamEvent> {
      calls++;
      throw new Error('Ollama error: EOF');
    }
    vi.spyOn(await import('../config/settings.js'), 'getConfig').mockReturnValue({
      requestTimeout: 30,
      agentMaxIterations: 25,
      agentMaxTokens: 100000,
      autoFixOnFailure: false,
      autoFixMaxRetries: 3,
    } as ReturnType<typeof import('../config/settings.js').getConfig>);
    await runAgentLoop(
      makeMockClient(bareEof),
      [{ role: 'user', content: 'hi' }],
      makeCallbacks(),
      new AbortController().signal,
    )
      .then(() => undefined)
      .catch(() => undefined);
    expect(calls).toBe(1);
    vi.restoreAllMocks();
  });

  it('gives up after the parse retries are spent', async () => {
    let calls = 0;
    async function* alwaysBad(): AsyncGenerator<StreamEvent> {
      calls++;
      throw new Error("Ollama error: invalid character '(' in string escape code");
    }
    const cb = makeCallbacks();
    vi.spyOn(await import('../config/settings.js'), 'getConfig').mockReturnValue({
      requestTimeout: 30,
      agentMaxIterations: 25,
      agentMaxTokens: 100000,
      autoFixOnFailure: false,
      autoFixMaxRetries: 3,
    } as ReturnType<typeof import('../config/settings.js').getConfig>);

    await runAgentLoop(makeMockClient(alwaysBad), [{ role: 'user', content: 'hi' }], cb, new AbortController().signal)
      .then(() => undefined)
      .catch(() => undefined);

    expect(calls).toBe(3); // the first attempt and two re-asks
    vi.restoreAllMocks();
  });

  // #271: a run that ends on a backend error is `infra`, and one that ends on
  // a tool call the backend could not parse is `malformed-call` -- neither is
  // the `bad-reasoning` they used to fall through to.
  it.each([
    ['OpenAI API request failed: 502 ', 'infra'],
    ['openai: EngineCore encountered an issue. See stack trace (above) for the root cause.', 'infra'],
    ["Ollama error: invalid character '(' in string escape code", 'malformed-call'],
    // #674: a cut-off call once the re-asks are spent; a bare EOF stays infra.
    ['Ollama error: EOF: the output stopped partway through a tool call (tool call parsing failed)', 'malformed-call'],
    ['Ollama error: EOF', 'infra'],
  ])('reports the run that ended on "%s" as %s, and still rethrows', async (message, bucket) => {
    async function* fails(): AsyncGenerator<StreamEvent> {
      throw new Error(message);
    }
    const outcomes: unknown[] = [];
    const cb = { ...makeCallbacks(), onOutcome: (b: unknown) => outcomes.push(b) };
    vi.spyOn(await import('../config/settings.js'), 'getConfig').mockReturnValue({
      requestTimeout: 30,
      agentMaxIterations: 25,
      agentMaxTokens: 100000,
      autoFixOnFailure: false,
      autoFixMaxRetries: 3,
    } as ReturnType<typeof import('../config/settings.js').getConfig>);

    const err = await runAgentLoop(
      makeMockClient(fails),
      [{ role: 'user', content: 'hi' }],
      cb,
      new AbortController().signal,
    )
      .then(() => null)
      .catch((e: Error) => e);

    expect(err?.message).toBe(message);
    expect(outcomes).toEqual([bucket]);
    vi.restoreAllMocks();
  });

  // #108: the backoff before a retry ignored Stop.
  it.each(['at once', 'during'] as const)('ends promptly when stopped %s the retry backoff', async (mode) => {
    let calls = 0;
    async function* flaky(): AsyncGenerator<StreamEvent> {
      calls++;
      throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNRESET' } });
    }
    const ac = new AbortController();
    const cb = makeCallbacks();
    const onText = cb.onText;
    cb.onText = (t: string) => {
      onText(t);
      if (t.includes('Network hiccup')) setTimeout(() => ac.abort(), mode === 'during' ? 100 : 0);
    };
    vi.spyOn(await import('../config/settings.js'), 'getConfig').mockReturnValue({
      requestTimeout: 30,
      agentMaxIterations: 25,
      agentMaxTokens: 100000,
      autoFixOnFailure: false,
      autoFixMaxRetries: 3,
    } as ReturnType<typeof import('../config/settings.js').getConfig>);

    const started = Date.now();
    await runAgentLoop(makeMockClient(flaky), [{ role: 'user', content: 'hi' }], cb, ac.signal).catch(() => {});

    expect(Date.now() - started).toBeLessThan(1000); // the first backoff is 1.5 s
    expect(calls).toBe(1); // and no retry was sent after Stop
    vi.restoreAllMocks();
  });

  it('reprompts ONCE on an empty turn, then stops when silence recurs', async () => {
    // A turn with no text and no tool calls used to end the run immediately —
    // three models terminated real eval runs that way right after a
    // successful read (2026-08 audit: granite ×2 deterministic, ministral ×1),
    // recording 'natural' completion with no answer. The loop now injects one
    // bounded continue reprompt; a second silent turn still ends the run.
    async function* emptyResponse(): AsyncGenerator<StreamEvent> {
      yield { type: 'stop', stopReason: 'end_turn' };
    }

    const cb = makeCallbacks();
    const ac = new AbortController();

    vi.spyOn(await import('../config/settings.js'), 'getConfig').mockReturnValue({
      requestTimeout: 30,
      agentMaxIterations: 25,
      agentMaxTokens: 100000,
      autoFixOnFailure: false,
      autoFixMaxRetries: 3,
    } as ReturnType<typeof import('../config/settings.js').getConfig>);

    const messages: ChatMessage[] = [{ role: 'user', content: 'hello' }];
    await runAgentLoop(makeMockClient(emptyResponse), messages, cb, ac.signal);

    // One reprompt notice, one injected user message, then a clean stop.
    expect(cb.texts.join('')).toContain('Empty model turn');
    // The second empty turn ended the run — exactly one injection, no loop.
    // (The injected [Empty response] message lives on the loop's internal
    // message copy, not the caller's array.)
    expect(cb.texts.join('').match(/Empty model turn/g)).toHaveLength(1);

    vi.restoreAllMocks();
  });

  // A turn cut off at the output limit is not an answer. The stop reason was
  // recorded and never read, so a reasoning model stopped mid-thought ended
  // the run as if finished.
  it('continues a turn cut off at the output limit, keeping what was written', async () => {
    let turn = 0;
    const seen: ChatMessage[][] = [];
    async function* replies(msgs: ChatMessage[]): AsyncGenerator<StreamEvent> {
      seen.push([...msgs]);
      turn++;
      if (turn === 1) {
        yield { type: 'text', text: 'The answer is the sum of' };
        yield { type: 'stop', stopReason: 'max_tokens' };
      } else {
        yield { type: 'text', text: ' 2 and 2, which is 4.' };
        yield { type: 'stop', stopReason: 'end_turn' };
      }
    }
    const client = {
      streamChat: (msgs: ChatMessage[]) => replies(msgs),
      getSystemPrompt: () => '',
      getRouter: () => null,
    } as unknown as SideCarClient;
    vi.spyOn(await import('../config/settings.js'), 'getConfig').mockReturnValue({
      requestTimeout: 30,
      agentMaxIterations: 25,
      agentMaxTokens: 100000,
      autoFixOnFailure: false,
      autoFixMaxRetries: 3,
    } as ReturnType<typeof import('../config/settings.js').getConfig>);

    const cb = makeCallbacks();
    await runAgentLoop(client, [{ role: 'user', content: 'what is 2+2?' }], cb, new AbortController().signal);

    expect(turn).toBe(2);
    expect(cb.texts.join('')).toContain('reached the output limit');
    // The second request carried the partial answer and the continue note.
    const second = JSON.stringify(seen[1]);
    expect(second).toContain('The answer is the sum of');
    expect(second).toContain('[Output limit]');
    vi.restoreAllMocks();
  });

  it('continues at most twice when every turn hits the output limit', async () => {
    let turns = 0;
    async function* alwaysCut(): AsyncGenerator<StreamEvent> {
      turns++;
      yield { type: 'text', text: `part ${turns}` };
      yield { type: 'stop', stopReason: 'max_tokens' };
    }
    vi.spyOn(await import('../config/settings.js'), 'getConfig').mockReturnValue({
      requestTimeout: 30,
      agentMaxIterations: 25,
      agentMaxTokens: 100000,
      autoFixOnFailure: false,
      autoFixMaxRetries: 3,
    } as ReturnType<typeof import('../config/settings.js').getConfig>);
    const cb = makeCallbacks();
    await runAgentLoop(makeMockClient(alwaysCut), [{ role: 'user', content: 'go' }], cb, new AbortController().signal);
    expect(turns).toBe(3);
    expect(cb.texts.join('').match(/reached the output limit/g)).toHaveLength(2);
    vi.restoreAllMocks();
  });

  // Reasoning that ends with no reply and no tool call is not an answer
  // (#506). It used to be promoted to the reply, enter the history, and end
  // the run once the other re-prompts were spent. It is held back only while
  // tools are offered, so these tests offer one.
  const WORK_IN_PROGRESS = 'Let me think about which line to change before I edit it. '.repeat(40);
  const offerReadFile = () => {
    catalog.tools = [MOCK_TOOLS[0]];
    onTestFinished(() => {
      catalog.tools = [];
    });
  };

  it('re-prompts a thinking-only turn to act and keeps the thinking out of the history', async () => {
    offerReadFile();
    let turn = 0;
    const seen: ChatMessage[][] = [];
    async function* replies(msgs: ChatMessage[]): AsyncGenerator<StreamEvent> {
      seen.push([...msgs]);
      turn++;
      if (turn === 1) {
        yield { type: 'thinking', thinking: WORK_IN_PROGRESS };
        yield { type: 'stop', stopReason: 'end_turn' };
      } else {
        yield { type: 'text', text: 'It is 4.' };
        yield { type: 'stop', stopReason: 'end_turn' };
      }
    }
    const client = {
      streamChat: (msgs: ChatMessage[]) => replies(msgs),
      getSystemPrompt: () => '',
      getRouter: () => null,
    } as unknown as SideCarClient;
    vi.spyOn(await import('../config/settings.js'), 'getConfig').mockReturnValue({
      requestTimeout: 30,
      agentMaxIterations: 25,
      agentMaxTokens: 100000,
      autoFixOnFailure: false,
      autoFixMaxRetries: 3,
    } as ReturnType<typeof import('../config/settings.js').getConfig>);

    const cb = makeCallbacks();
    await runAgentLoop(client, [{ role: 'user', content: 'what is 2+2?' }], cb, new AbortController().signal);

    expect(turn).toBe(2);
    expect(cb.texts.join('')).toContain('reasoned but took no action');
    const second = JSON.stringify(seen[1]);
    expect(second).toContain('[No action taken]');
    expect(second).not.toContain('Let me think about which line to change');
    vi.restoreAllMocks();
  });

  it(`re-prompts at most ${MAX_THINKING_ONLY_REPROMPTS} times, then accepts the thinking as the answer`, async () => {
    offerReadFile();
    let turns = 0;
    async function* alwaysThinking(): AsyncGenerator<StreamEvent> {
      turns++;
      yield { type: 'thinking', thinking: WORK_IN_PROGRESS };
      yield { type: 'stop', stopReason: 'end_turn' };
    }
    vi.spyOn(await import('../config/settings.js'), 'getConfig').mockReturnValue({
      requestTimeout: 30,
      agentMaxIterations: 25,
      agentMaxTokens: 100000,
      autoFixOnFailure: false,
      autoFixMaxRetries: 3,
    } as ReturnType<typeof import('../config/settings.js').getConfig>);
    const cb = makeCallbacks();
    await runAgentLoop(
      makeMockClient(alwaysThinking),
      [{ role: 'user', content: 'what is 2+2?' }],
      cb,
      new AbortController().signal,
    );
    expect(turns).toBe(MAX_THINKING_ONLY_REPROMPTS + 1);
    expect(cb.texts.join('').match(/reasoned but took no action/g)).toHaveLength(MAX_THINKING_ONLY_REPROMPTS);
    // The last turn's thinking was promoted, so the user still sees an answer.
    expect(cb.texts.join('')).toContain('Let me think about which line to change');
    vi.restoreAllMocks();
  });

  it('starts the thinking-only re-prompts over after a tool call, and flags a run that ends on promoted thinking', async () => {
    // #666: counted per run, the limit was spent early in a long run, and a
    // later thinking-only turn ended the run mid-reasoning.
    offerReadFile();
    let turns = 0;
    async function* script(): AsyncGenerator<StreamEvent> {
      turns++;
      if (turns === 3) {
        yield {
          type: 'tool_use',
          toolUse: { type: 'tool_use', id: 'tc1', name: 'read_file', input: { path: 'x.ts' } },
        };
        yield { type: 'stop', stopReason: 'tool_use' };
        return;
      }
      yield { type: 'thinking', thinking: WORK_IN_PROGRESS };
      yield { type: 'stop', stopReason: 'end_turn' };
    }
    vi.spyOn(await import('../config/settings.js'), 'getConfig').mockReturnValue({
      requestTimeout: 30,
      agentMaxIterations: 25,
      agentMaxTokens: 100000,
      autoFixOnFailure: false,
      autoFixMaxRetries: 3,
    } as ReturnType<typeof import('../config/settings.js').getConfig>);
    const cb = makeCallbacks();
    const outcomes: unknown[] = [];
    cb.onOutcome = (_bucket, meta) => outcomes.push(meta);
    const client = { ...makeMockClient(script), getModel: () => 'mock-model' } as unknown as SideCarClient;
    await runAgentLoop(client, [{ role: 'user', content: 'fix it' }], cb, new AbortController().signal);
    // Two re-prompts, the tool call, two more re-prompts, then the promoted turn.
    expect(turns).toBe(2 * MAX_THINKING_ONLY_REPROMPTS + 2);
    expect(cb.texts.join('').match(/reasoned but took no action/g)).toHaveLength(2 * MAX_THINKING_ONLY_REPROMPTS);
    expect(outcomes).toEqual([expect.objectContaining({ termination: 'natural', endedOnPromotedThinking: true })]);
    vi.restoreAllMocks();
  });

  it('does not flag a run that ends on an answer the model wrote', async () => {
    offerReadFile();
    async function* answer(): AsyncGenerator<StreamEvent> {
      yield { type: 'text', text: 'It is 4.' };
      yield { type: 'stop', stopReason: 'end_turn' };
    }
    vi.spyOn(await import('../config/settings.js'), 'getConfig').mockReturnValue({
      requestTimeout: 30,
      agentMaxIterations: 25,
      agentMaxTokens: 100000,
      autoFixOnFailure: false,
      autoFixMaxRetries: 3,
    } as ReturnType<typeof import('../config/settings.js').getConfig>);
    const cb = makeCallbacks();
    const outcomes: unknown[] = [];
    cb.onOutcome = (_bucket, meta) => outcomes.push(meta);
    await runAgentLoop(
      makeMockClient(answer),
      [{ role: 'user', content: 'what is 2+2?' }],
      cb,
      new AbortController().signal,
    );
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).not.toHaveProperty('endedOnPromotedThinking');
    vi.restoreAllMocks();
  });

  it('records a text-only answer in the returned history so the next prompt does not re-answer it', async () => {
    // A text-only final turn used to end the run without ever entering
    // history. The next prompt then followed an apparently unanswered one,
    // and the model answered the old question again before the new one.
    async function* answering(): AsyncGenerator<StreamEvent> {
      yield { type: 'text', text: 'The answer is 42.' };
      yield { type: 'stop', stopReason: 'end_turn' };
    }

    vi.spyOn(await import('../config/settings.js'), 'getConfig').mockReturnValue({
      requestTimeout: 30,
      agentMaxIterations: 25,
      agentMaxTokens: 100000,
      autoFixOnFailure: false,
      autoFixMaxRetries: 3,
    } as ReturnType<typeof import('../config/settings.js').getConfig>);

    const result = await runAgentLoop(
      makeMockClient(answering),
      [{ role: 'user', content: 'what is the answer?' }],
      makeCallbacks(),
      new AbortController().signal,
    );

    const last = result[result.length - 1];
    expect(last.role).toBe('assistant');
    expect(JSON.stringify(last.content)).toContain('The answer is 42.');
    expect(result.filter((m) => m.role === 'assistant')).toHaveLength(1);

    vi.restoreAllMocks();
  });
});

// ---------------------------------------------------------------------------
// runAgentLoop — steer queue integration
// ---------------------------------------------------------------------------
describe('runAgentLoop — SteerQueue integration', () => {
  async function mockConfig() {
    const settings = await import('../config/settings.js');
    return vi.spyOn(settings, 'getConfig').mockReturnValue({
      requestTimeout: 30,
      agentMaxIterations: 25,
      agentMaxTokens: 100000,
      autoFixOnFailure: false,
      autoFixMaxRetries: 3,
      steerQueueCoalesceWindowMs: 0,
      steerQueueMaxPending: 5,
    } as ReturnType<typeof import('../config/settings.js').getConfig>);
  }

  function makeCallbacks(): AgentCallbacks & { texts: string[] } {
    const texts: string[] = [];
    return {
      texts,
      onText: (t: string) => texts.push(t),
      onToolCall: () => {},
      onToolResult: () => {},
      onDone: () => {},
    };
  }

  function makeMockClient(generator: () => AsyncGenerator<StreamEvent>): SideCarClient {
    return {
      streamChat: generator,
      getSystemPrompt: () => '',
      getRouter: () => null,
      getModel: () => 'mock-model',
    } as unknown as SideCarClient;
  }

  it('drains a queued nudge at the iteration boundary before streaming', async () => {
    await mockConfig();
    const queue = new SteerQueue();
    queue.enqueue('focus on the formula', 'nudge');

    // Capture messages the client sees on streamChat to prove the
    // coalesced turn landed before the stream started.
    const streamMessages: ChatMessage[][] = [];
    async function* responder(messages: ChatMessage[]): AsyncGenerator<StreamEvent> {
      streamMessages.push(messages.slice());
      yield { type: 'text', text: 'acknowledged' };
      yield { type: 'stop', stopReason: 'end_turn' };
    }

    const client = {
      streamChat: responder,
      getSystemPrompt: () => '',
      getRouter: () => null,
      getModel: () => 'mock-model',
    } as unknown as SideCarClient;

    await runAgentLoop(client, [{ role: 'user', content: 'hello' }], makeCallbacks(), new AbortController().signal, {
      steerQueue: queue,
      maxIterations: 1,
    });

    expect(streamMessages).toHaveLength(1);
    const turn1 = streamMessages[0];
    // The drained coalesced user message is appended to the
    // conversation before streaming starts.
    const coalesced = turn1.find(
      (m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes('Your running instructions'),
    );
    expect(coalesced).toBeDefined();
    expect(coalesced!.content).toContain('focus on the formula');
    expect(queue.size()).toBe(0);

    vi.restoreAllMocks();
  });

  it('emits the "Applying queued steer" breadcrumb on drain', async () => {
    await mockConfig();
    const queue = new SteerQueue();
    queue.enqueue('nudge text', 'nudge');

    async function* responder(): AsyncGenerator<StreamEvent> {
      yield { type: 'text', text: 'ok' };
      yield { type: 'stop', stopReason: 'end_turn' };
    }
    const cb = makeCallbacks();
    await runAgentLoop(makeMockClient(responder), [{ role: 'user', content: 'hi' }], cb, new AbortController().signal, {
      steerQueue: queue,
      maxIterations: 1,
    });
    expect(cb.texts.some((t) => t.includes('Applying 1 queued steer'))).toBe(true);
    vi.restoreAllMocks();
  });

  it('interrupt steer aborts the active stream and the next iteration drains + re-streams', async () => {
    await mockConfig();
    const queue = new SteerQueue();
    let turnCount = 0;
    const turnMessages: ChatMessage[][] = [];

    async function* responder(messages: ChatMessage[]): AsyncGenerator<StreamEvent> {
      turnMessages.push(messages.slice());
      turnCount += 1;
      if (turnCount === 1) {
        // Enqueue an interrupt asynchronously while the stream is "in flight"
        setTimeout(() => queue.enqueue('stop, use the wavelet instead', 'interrupt'), 0);
        // Simulate a long-running stream: yield text forever until aborted.
        // We yield one chunk, then await a promise that resolves when the
        // signal aborts — consumer is the loop's streamOneTurn which
        // exits on signal.aborted.
        for (let i = 0; i < 100; i++) {
          yield { type: 'text', text: '.' };
          await new Promise((r) => setTimeout(r, 10));
        }
        yield { type: 'stop', stopReason: 'end_turn' };
      } else {
        yield { type: 'text', text: 'pivoted' };
        yield { type: 'stop', stopReason: 'end_turn' };
      }
    }

    const client = {
      streamChat: responder,
      getSystemPrompt: () => '',
      getRouter: () => null,
      getModel: () => 'mock-model',
    } as unknown as SideCarClient;

    const cb = makeCallbacks();
    await runAgentLoop(
      client,
      [{ role: 'user', content: 'build a low-pass filter' }],
      cb,
      new AbortController().signal,
      { steerQueue: queue, maxIterations: 3 },
    );

    // Two iterations happened: one aborted by the interrupt,
    // one resumed after draining the queued steer.
    expect(turnCount).toBe(2);
    // Second turn's message history contains the coalesced steer.
    const turn2 = turnMessages[1];
    const coalesced = turn2.find(
      (m) => m.role === 'user' && typeof m.content === 'string' && m.content.includes('Your running instructions'),
    );
    expect(coalesced).toBeDefined();
    expect(coalesced!.content).toContain('use the wavelet instead');
    expect(cb.texts).toContain('pivoted');

    vi.restoreAllMocks();
  }, 10_000);

  it('outer signal abort terminates the run — does not trigger steer-interrupt resume path', async () => {
    await mockConfig();
    const queue = new SteerQueue();

    let turnCount = 0;
    async function* responder(): AsyncGenerator<StreamEvent> {
      turnCount += 1;
      for (let i = 0; i < 100; i++) {
        yield { type: 'text', text: '.' };
        await new Promise((r) => setTimeout(r, 10));
      }
      yield { type: 'stop', stopReason: 'end_turn' };
    }

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50); // user hits Stop

    await runAgentLoop(makeMockClient(responder), [{ role: 'user', content: 'go' }], makeCallbacks(), ac.signal, {
      steerQueue: queue,
    });

    // Only one turn ran — outer abort terminated the run; steer queue
    // is empty so no accidental re-entry.
    expect(turnCount).toBe(1);
    vi.restoreAllMocks();
  }, 10_000);

  it('no steerQueue option preserves legacy behavior (no drain, no extra messages)', async () => {
    await mockConfig();
    const streamMessages: ChatMessage[][] = [];
    async function* responder(messages: ChatMessage[]): AsyncGenerator<StreamEvent> {
      streamMessages.push(messages.slice());
      yield { type: 'text', text: 'ok' };
      yield { type: 'stop', stopReason: 'end_turn' };
    }
    const client = {
      streamChat: responder,
      getSystemPrompt: () => '',
      getRouter: () => null,
      getModel: () => 'mock-model',
    } as unknown as SideCarClient;

    await runAgentLoop(client, [{ role: 'user', content: 'hello' }], makeCallbacks(), new AbortController().signal, {
      maxIterations: 1,
    });
    // Only the original user message — no coalesced injection.
    const hasCoalesced = streamMessages[0].some(
      (m) => typeof m.content === 'string' && m.content.includes('Your running instructions'),
    );
    expect(hasCoalesced).toBe(false);
    vi.restoreAllMocks();
  });
});

// ---------------------------------------------------------------------------
// runAgentLoop — policy hook enforcement (T24-CRITICAL)
// ---------------------------------------------------------------------------
describe('runAgentLoop — policy hook enforcement', () => {
  async function stubConfig() {
    const settings = await import('../config/settings.js');
    return vi.spyOn(settings, 'getConfig').mockReturnValue({
      requestTimeout: 30,
      agentMaxIterations: 25,
      agentMaxTokens: 100_000,
      autoFixOnFailure: false,
      autoFixMaxRetries: 3,
    } as ReturnType<typeof import('../config/settings.js').getConfig>);
  }

  function makeCallbacks(): AgentCallbacks & { texts: string[] } {
    const texts: string[] = [];
    return {
      texts,
      onText: (t: string) => texts.push(t),
      onToolCall: () => {},
      onToolResult: () => {},
      onDone: () => {},
    };
  }

  function makeMockClient(): SideCarClient {
    async function* responder(): AsyncGenerator<StreamEvent> {
      yield { type: 'text', text: 'done' };
      yield { type: 'stop', stopReason: 'end_turn' };
    }
    return {
      streamChat: responder,
      getSystemPrompt: () => '',
      getRouter: () => null,
      getModel: () => 'mock-model',
    } as unknown as SideCarClient;
  }

  it('halts the loop and emits a user-facing alert when a hook throws', async () => {
    await stubConfig();
    const cb = makeCallbacks();

    const crashHook: PolicyHook = {
      name: 'deliberate-crash',
      async onEmptyResponse() {
        throw new Error('simulated policy violation');
      },
    };

    const opts: AgentOptions = {
      extraPolicyHooks: [crashHook],
      maxIterations: 3,
    };

    // Must not throw — PolicyEnforcementError is caught inside runAgentLoop.
    await expect(
      runAgentLoop(makeMockClient(), [{ role: 'user', content: 'hi' }], cb, new AbortController().signal, opts),
    ).resolves.toBeDefined();

    // The loop must have emitted a ⛔ user-facing alert referencing the hook name.
    const alert = cb.texts.find((t) => t.includes('policy enforcement failure'));
    expect(alert).toBeDefined();
    expect(alert).toContain('deliberate-crash');

    vi.restoreAllMocks();
  });

  it('does not re-throw PolicyEnforcementError — finalize still runs', async () => {
    await stubConfig();
    const doneCalled = { value: false };
    const cb: AgentCallbacks = {
      onText: () => {},
      onToolCall: () => {},
      onToolResult: () => {},
      onDone: () => {
        doneCalled.value = true;
      },
    };

    const crashHook: PolicyHook = {
      name: 'crash2',
      async onEmptyResponse() {
        throw new Error('policy crash 2');
      },
    };

    await runAgentLoop(makeMockClient(), [{ role: 'user', content: 'hi' }], cb, new AbortController().signal, {
      extraPolicyHooks: [crashHook],
      maxIterations: 1,
    });

    expect(doneCalled.value).toBe(true);
    vi.restoreAllMocks();
  });
});

// ---------------------------------------------------------------------------
// runAgentLoop — partial message recovery on non-policy errors
// ---------------------------------------------------------------------------
describe('runAgentLoop — partial message recovery', () => {
  async function stubConfig() {
    const settings = await import('../config/settings.js');
    return vi.spyOn(settings, 'getConfig').mockReturnValue({
      requestTimeout: 30,
      agentMaxIterations: 10,
      agentMaxTokens: 100_000,
      autoFixOnFailure: false,
      autoFixMaxRetries: 3,
      promptPruningEnabled: false,
    } as ReturnType<typeof import('../config/settings.js').getConfig>);
  }

  function makeCallbacks(): AgentCallbacks {
    return { onText: () => {}, onToolCall: () => {}, onToolResult: () => {}, onDone: () => {} };
  }

  it('attaches state.messages as partialMessages on non-PolicyEnforcementError before rethrowing', async () => {
    await stubConfig();

    // First stream call: yields a tool_use so the loop adds an assistant
    // message (and a tool-result message after dispatch) before the second call.
    // Second stream call: throws a plain backend error.
    let callCount = 0;
    async function* twoRoundStream(): AsyncGenerator<StreamEvent> {
      callCount++;
      if (callCount === 1) {
        yield {
          type: 'tool_use',
          toolUse: { type: 'tool_use', id: 'tc1', name: 'read_file', input: { path: 'x.ts' } },
        };
        yield { type: 'stop', stopReason: 'tool_use' };
      } else {
        throw new Error('network failure on round 2');
      }
    }

    const client = {
      streamChat: twoRoundStream,
      getSystemPrompt: () => '',
      getRouter: () => null,
      getModel: () => 'mock-model',
    } as unknown as SideCarClient;

    const initial: ChatMessage[] = [{ role: 'user', content: 'do stuff' }];
    let caughtErr: (Error & { partialMessages?: ChatMessage[] }) | undefined;

    try {
      await runAgentLoop(client, initial, makeCallbacks(), new AbortController().signal);
    } catch (err) {
      caughtErr = err as Error & { partialMessages?: ChatMessage[] };
    }

    expect(caughtErr).toBeDefined();
    expect(caughtErr!.message).toBe('network failure on round 2');
    // partialMessages must be set and contain more than the initial user message —
    // the loop added at least an assistant message before the error fired.
    expect(Array.isArray(caughtErr!.partialMessages)).toBe(true);
    expect(caughtErr!.partialMessages!.length).toBeGreaterThan(initial.length);

    vi.restoreAllMocks();
  });

  it('does not rethrow PolicyEnforcementError (no partialMessages needed)', async () => {
    await stubConfig();

    // A hook that throws a plain error — the HookBus wraps it as PolicyEnforcementError.
    const crashHook: PolicyHook = {
      name: 'policycrash',
      async onEmptyResponse() {
        throw new Error('policy violation');
      },
    };

    async function* responder(): AsyncGenerator<StreamEvent> {
      yield { type: 'stop', stopReason: 'end_turn' };
    }
    const client = {
      streamChat: responder,
      getSystemPrompt: () => '',
      getRouter: () => null,
      getModel: () => 'mock-model',
    } as unknown as SideCarClient;

    let caught: Error | undefined;
    try {
      await runAgentLoop(client, [{ role: 'user', content: 'hi' }], makeCallbacks(), new AbortController().signal, {
        extraPolicyHooks: [crashHook],
      });
    } catch (err) {
      caught = err as Error;
    }

    // PolicyEnforcementError is caught inside the loop — no rethrow, nothing for caller to handle.
    expect(caught).toBeUndefined();

    vi.restoreAllMocks();
  });
});

// #108: the escalation reprompt was pushed between the assistant's tool_use and
// its tool_result, a history OpenAI-compatible servers reject with a 400.
describe('runAgentLoop — escalation reprompt ordering', () => {
  it('puts the rewrite escalation after the tool results it reacts to', async () => {
    const settings = await import('../config/settings.js');
    vi.spyOn(settings, 'getConfig').mockReturnValue({
      requestTimeout: 30,
      agentMaxIterations: 5,
      agentMaxTokens: 100_000,
      autoFixOnFailure: false,
      autoFixMaxRetries: 3,
      promptPruningEnabled: false,
      toolPermissions: {},
      hooks: {},
    } as ReturnType<typeof import('../config/settings.js').getConfig>);

    let calls = 0;
    async function* stream(): AsyncGenerator<StreamEvent> {
      calls++;
      if (calls === 1) {
        yield {
          type: 'tool_use',
          toolUse: { type: 'tool_use', id: 'w1', name: 'write_file', input: { path: 'gui.py', content: 'x = 1\n' } },
        };
        yield { type: 'stop', stopReason: 'tool_use' };
      } else {
        yield { type: 'text', text: 'ok' };
        yield { type: 'stop', stopReason: 'end_turn' };
      }
    }
    const client = {
      streamChat: stream,
      getSystemPrompt: () => '',
      getRouter: () => null,
      getModel: () => 'mock-model',
    } as unknown as SideCarClient;
    const blockedWrite = {
      definition: MOCK_TOOLS[1],
      requiresApproval: false,
      executor: async () => {
        throw new Error('write_file to `gui.py` was NOT applied. Make this change with edit_file instead.');
      },
    };

    const messages = await runAgentLoop(
      client,
      [{ role: 'user', content: 'fix gui.py' }],
      { onText: () => {}, onToolCall: () => {}, onToolResult: () => {}, onDone: () => {} },
      new AbortController().signal,
      { extraTools: [blockedWrite] as never, approvalMode: 'autonomous', maxIterations: 5 },
    );

    const blocks = (m: ChatMessage) => (Array.isArray(m.content) ? m.content : []);
    const useAt = messages.findIndex((m) => m.role === 'assistant' && blocks(m).some((b) => b.type === 'tool_use'));
    expect(useAt).toBeGreaterThan(-1);
    // The message right after the tool_use carries its result...
    expect(blocks(messages[useAt + 1]).some((b) => b.type === 'tool_result')).toBe(true);
    // ...and the escalation follows it.
    const steerAt = messages.findIndex((m) =>
      blocks(m).some((b) => b.type === 'text' && /STOP calling write_file/.test(b.text)),
    );
    expect(steerAt).toBeGreaterThan(useAt + 1);

    vi.restoreAllMocks();
  });
});

describe('toolCallParseErrorDetail', () => {
  it.each([
    ["Ollama error: invalid character '(' in string escape code", "invalid character '(' in string escape code"],
    [
      'Ollama request failed: 500 Internal Server Error — {"error":"error parsing tool call: raw=\'{...}\', err=unexpected end of JSON input"}',
      "error parsing tool call: raw='{...}', err=unexpected end of JSON input\"}",
    ],
    // #501: the XML tool-call parser's messages, verbatim from Lite-300 runs.
    ['Ollama error: XML syntax error on line 11: unexpected EOF', 'XML syntax error on line 11: unexpected EOF'],
    [
      'Ollama error: expected element type <function> but have <parameter>',
      'expected element type <function> but have <parameter>',
    ],
    [
      'Ollama error: XML syntax error on line 8: element <function> closed by </parameter>',
      'XML syntax error on line 8: element <function> closed by </parameter>',
    ],
    [
      'Ollama error: XML syntax error on line 2: unexpected end element </function>',
      'XML syntax error on line 2: unexpected end element </function>',
    ],
    [
      'Ollama error: EOF: the output stopped partway through a tool call (tool call parsing failed)',
      'EOF: the output stopped partway through a tool call (tool call parsing failed)',
    ],
  ])('recognizes %s', (message, detail) => {
    expect(toolCallParseErrorDetail(new Error(message))).toBe(detail);
  });

  it('tells the XML forms from the JSON ones', () => {
    expect(isXmlToolCallParseError('XML syntax error on line 11: unexpected EOF')).toBe(true);
    expect(isXmlToolCallParseError('expected element type <function> but have <parameter>')).toBe(true);
    expect(isXmlToolCallParseError("invalid character '(' in string escape code")).toBe(false);
    expect(isXmlToolCallParseError('unexpected end of JSON input')).toBe(false);
  });

  it.each([
    'Ollama error: model requires more system memory',
    'fetch failed',
    "Anthropic error: invalid character '(' in string escape code",
    'Ollama error: EOF',
  ])('ignores %s', (message) => {
    expect(toolCallParseErrorDetail(new Error(message))).toBeNull();
  });
});

describe('unofferedToolName', () => {
  it.each([
    ["Ollama error: tool 'web_search' not found", 'web_search'],
    ['Ollama request failed: 500 Internal Server Error — {"error":"tool \'run_tests\' not found"}', 'run_tests'],
    // #501: prose in the name slot, with an apostrophe and over 100 characters.
    [
      "Ollama error: tool 'Let's look at the template files to understand how the `app_list` context is used:[TOOL_CALLS]read_file' not found",
      "Let's look at the template files to understand how the `app_list` context is used:[TOOL_CALLS]read_file",
    ],
    [`Ollama error: tool '${'x'.repeat(150)}' not found`, 'x'.repeat(150)],
  ])('recognizes %s', (message, name) => {
    expect(unofferedToolName(new Error(message))).toBe(name);
  });

  it('quotes a long name cut at 80 characters, and a short one whole', () => {
    expect(quotedToolName('web_search')).toBe('web_search');
    expect(quotedToolName('x'.repeat(80))).toBe('x'.repeat(80));
    expect(quotedToolName('x'.repeat(81))).toBe(`${'x'.repeat(80)}…`);
  });

  it.each([
    "Ollama error: invalid character '(' in string escape code",
    "Ollama error: model 'gemma4:e4b' not found",
    "Anthropic error: tool 'web_search' not found",
  ])('ignores %s', (message) => {
    expect(unofferedToolName(new Error(message))).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// runAgentLoop — #222: a read-only loop before any edit gets one nudge
// ---------------------------------------------------------------------------
describe('runAgentLoop — one nudge before stopping a pre-edit read-only loop (#222)', () => {
  it('injects the nudge once as a user message, then stops if the model keeps repeating', async () => {
    const settings = await import('../config/settings.js');
    vi.spyOn(settings, 'getConfig').mockReturnValue({
      requestTimeout: 30,
      agentMaxIterations: 20,
      agentMaxTokens: 100_000,
      autoFixOnFailure: false,
      autoFixMaxRetries: 3,
      promptPruningEnabled: false,
    } as ReturnType<typeof import('../config/settings.js').getConfig>);

    let calls = 0;
    async function* sameReadEveryTurn(): AsyncGenerator<StreamEvent> {
      calls++;
      yield {
        type: 'tool_use',
        toolUse: { type: 'tool_use', id: `r${calls}`, name: 'read_file', input: { path: 'missing.ts' } },
      };
      yield { type: 'stop', stopReason: 'tool_use' };
    }
    const client = {
      streamChat: sameReadEveryTurn,
      getSystemPrompt: () => '',
      getRouter: () => null,
      getModel: () => 'mock-model',
    } as unknown as SideCarClient;
    const texts: string[] = [];
    const cb: AgentCallbacks = {
      onText: (t) => texts.push(t),
      onToolCall: () => {},
      onToolResult: () => {},
      onDone: () => {},
    };

    const messages = await runAgentLoop(
      client,
      [{ role: 'user', content: 'find it' }],
      cb,
      new AbortController().signal,
    );

    const nudges = messages.filter(
      (m) =>
        m.role === 'user' && typeof m.content === 'string' && m.content.includes('keeps returning the same result'),
    );
    expect(nudges).toHaveLength(1);
    const all = texts.join('');
    expect(all).toContain('asking the agent to act on it');
    // Still terminates: the repeat after the nudge stops the run, as before.
    expect(all).toContain('Agent stopped');
    expect(all.indexOf('asking the agent to act on it')).toBeLessThan(all.indexOf('Agent stopped'));
    expect(calls).toBeLessThan(20);
    vi.restoreAllMocks();
  });
});
