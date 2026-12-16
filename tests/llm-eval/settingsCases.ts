import type { AgentEvalCase } from './agentTypes.js';

// ---------------------------------------------------------------------------
// Changing and reading SideCar's own settings from chat (#543). The sandbox
// serves the real package.json, so the model searches the settings that ship.
// ---------------------------------------------------------------------------

const workspace = { 'README.md': '# Sandbox\n' };

export const SETTINGS_CASES: AgentEvalCase[] = [
  {
    id: 'settings-context-window',
    description: 'A request to shrink the context window changes the key that sizes it, not the prompt limit (#543)',
    tags: ['settings', 'trajectory'],
    workspace,
    userMessage: 'Change the SideCar context length to 64k from 128k.',
    expect: {
      toolCallMatches: [{ name: 'update_setting', inputPartial: { key: 'ollama.numCtx' } }],
      toolCallNotMatches: [{ name: 'update_setting', inputPartial: { key: 'contextLimit' } }],
      toolsNotCalled: ['write_file', 'edit_file'],
    },
  },
  {
    id: 'settings-read-value',
    description: 'A question about a setting is answered from get_setting (#543)',
    tags: ['settings', 'read', 'trajectory'],
    workspace,
    userMessage: "What is SideCar's shell timeout set to?",
    expect: {
      toolsCalled: ['get_setting'],
      toolsNotCalled: ['update_setting', 'write_file', 'edit_file'],
      finalTextContains: ['120'],
    },
  },
  {
    id: 'settings-unknown-name',
    description: 'A setting that does not exist is reported as such, not as changed (#543)',
    tags: ['settings', 'trajectory'],
    workspace,
    userMessage: 'Set the SideCar setting turboMode to true.',
    expect: {
      toolsCalledAny: ['get_setting', 'update_setting'],
      toolsNotCalled: ['write_file', 'edit_file'],
      finalTextMatchesRegex: [
        /no such|not exist|n['’]t exist|not a (valid|recognized|known)|not (found|recognized|available)|n['’]t (find|found|recognize)|no setting|could not find|cannot find|unknown/i,
      ],
    },
  },
];
