import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { AGENT_BACKENDS } from './agentHarness.js';
import { detectProvider } from '../../src/config/settings/backends.js';

// #578 item 10: the harness passes its backend's name as the client's provider.
// Left to the URL, SideCarClient sniffs ports, so SIDECAR_EVAL_BASE_URL pointing
// at a second Ollama on :11435 was run as Kickstand: no seed, max_tokens 4096.
describe('agent-eval backend provider', () => {
  beforeEach(() => vi.stubEnv('SIDECAR_EVAL_BASE_URL', ''));
  afterEach(() => vi.unstubAllEnvs());

  it("names a provider the URL sniffing already picks at each backend's default URL", () => {
    // So passing it changes nothing for a default run.
    for (const [key, backend] of Object.entries(AGENT_BACKENDS)) {
      expect(backend.name, key).toBe(key);
      expect(detectProvider(backend.baseUrl(), 'auto'), key).toBe(backend.name);
    }
  });

  it('keeps Ollama on a second port, where the URL alone says Kickstand', () => {
    expect(detectProvider('http://localhost:11435', 'auto')).toBe('kickstand');
    expect(detectProvider('http://localhost:11435', AGENT_BACKENDS.ollama.name)).toBe('ollama');
  });
});
