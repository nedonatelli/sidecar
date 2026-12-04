import * as fs from 'fs';
import * as path from 'path';

/**
 * Writes eval failure details to a markdown file so Claude Code can read
 * them directly without copy-paste. Each eval runner appends its section.
 *
 * File path: eval-failures.md at the project root (gitignored).
 * Cleared once per vitest run, then appended. A module-level "cleared" flag
 * used to clear it once per module instead, and vitest gives each eval file
 * its own module instance, so every file erased the sections the earlier
 * files wrote. The run is named by SIDECAR_EVAL_RUN_ID, which
 * vitest.eval.config.ts sets once in the main process and every worker
 * inherits; the file's first line records it.
 */

const REPORT_PATH = process.env.SIDECAR_EVAL_REPORT ?? path.join(process.cwd(), 'eval-failures.md');

function runMarker(): string {
  return `<!-- eval run ${process.env.SIDECAR_EVAL_RUN_ID ?? `pid ${process.pid}`} -->\n`;
}

function ensureCleared(): void {
  const marker = runMarker();
  let current = '';
  try {
    current = fs.readFileSync(REPORT_PATH, 'utf8');
  } catch {
    /* absent: start it */
  }
  if (!current.startsWith(marker)) fs.writeFileSync(REPORT_PATH, marker, 'utf8');
}

export function appendFailure(suiteName: string, caseId: string, detail: string): void {
  ensureCleared();
  const block = `### ${suiteName} — ${caseId}\n\n${detail}\n\n---\n`;
  fs.appendFileSync(REPORT_PATH, block, 'utf8');
}

export function writeHeader(suiteName: string): void {
  ensureCleared();
  fs.appendFileSync(REPORT_PATH, `## ${suiteName}\n\n`, 'utf8');
}

/**
 * `total` is the scored denominator. `unavailable` results (the API never
 * answered) are reported beside it, not in it, as the agent report does.
 */
export function writeSummary(passed: number, total: number, unavailable = 0): void {
  ensureCleared();
  const emoji = passed === total ? '✅' : '❌';
  const note = unavailable > 0 ? ` (${unavailable} api-unavailable, not counted)` : '';
  fs.appendFileSync(REPORT_PATH, `**${emoji} ${passed} / ${total} passed**${note}\n\n`, 'utf8');
}
