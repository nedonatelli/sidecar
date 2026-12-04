import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// #578 item 12: eval-failures.md was cleared on the first write of each module
// instance. Vitest gives each eval file its own, so a run of prompt.eval.ts
// then agent.eval.ts kept only the agent section. It is now cleared once per
// run, keyed by SIDECAR_EVAL_RUN_ID.
describe('evalReporter', () => {
  let dir: string;
  let report: string;
  const load = async () => {
    vi.resetModules();
    return import('./evalReporter.js');
  };

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-report-'));
    report = path.join(dir, 'eval-failures.md');
    vi.stubEnv('SIDECAR_EVAL_REPORT', report);
    vi.stubEnv('SIDECAR_EVAL_RUN_ID', 'run-1');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('keeps every eval file’s section within one run', async () => {
    (await load()).writeHeader('prompt layer');
    (await load()).writeHeader('agent loop'); // a second module instance, as the next eval file gets
    const text = fs.readFileSync(report, 'utf8');
    expect(text).toContain('## prompt layer');
    expect(text).toContain('## agent loop');
  });

  it('starts over for a new run', async () => {
    (await load()).writeHeader('old run');
    vi.stubEnv('SIDECAR_EVAL_RUN_ID', 'run-2');
    (await load()).writeHeader('new run');
    const text = fs.readFileSync(report, 'utf8');
    expect(text).not.toContain('old run');
    expect(text).toContain('## new run');
  });

  it('reports api-unavailable results beside the scored total, not in it', async () => {
    (await load()).writeSummary(7, 9, 2);
    expect(fs.readFileSync(report, 'utf8')).toContain('**❌ 7 / 9 passed** (2 api-unavailable, not counted)');
  });
});
