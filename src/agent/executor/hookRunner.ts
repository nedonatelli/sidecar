import { workspace } from 'vscode';
import { logger } from '../../system/logger.js';
import { getConfig, type SideCarConfig } from '../../config/settings.js';
import { checkWorkspaceConfigTrust } from '../../config/workspaceTrust.js';
import { redactSecrets } from '../securityScanner.js';
import { sanitizeEnvValue } from '../envSanitize.js';
import { runSpawnedHook } from '../spawnHook.js';

/**
 * Run a pre/post hook for a tool call .
 *
 * Returns an error message string if the hook failed (pre-hooks block
 * execution), or `undefined` on success / skip. Post-hook failures are
 * swallowed — they only warn to the console.
 *
 * Secrets are redacted from SIDECAR_INPUT / SIDECAR_OUTPUT before the
 * child process inherits the environment (audit cycle-3 MEDIUM #7).
 */
/** The hooks in the user's own settings, without any workspace value. */
function userHooks(): SideCarConfig['hooks'] {
  const cfg = workspace.getConfiguration('sidecar');
  const inspected = typeof cfg.inspect === 'function' ? cfg.inspect<SideCarConfig['hooks']>('hooks') : undefined;
  return inspected?.globalValue ?? {};
}

export async function runHook(
  phase: 'pre' | 'post',
  toolName: string,
  input: Record<string, unknown>,
  output?: string,
  injectedConfig?: SideCarConfig,
): Promise<string | undefined> {
  const config = injectedConfig ?? getConfig();
  const pick = (hooks: SideCarConfig['hooks']) => hooks[toolName]?.[phase] || hooks['*']?.[phase];
  let command = pick(config.hooks);

  if (!command) return undefined;

  // Warn once per session if hooks are defined at workspace level (supply-chain risk)
  const hookTrust = await checkWorkspaceConfigTrust(
    'hooks',
    'SideCar: This workspace defines hook commands that will execute shell commands. Only trust hooks from repositories you control.',
    { modal: true },
  );
  // Blocking the workspace's hooks keeps the user's own: they still run.
  if (hookTrust === 'blocked') command = pick(userHooks());
  if (!command) return undefined;

  const cwd = workspace.workspaceFolders?.[0]?.uri.fsPath;
  // Redact secret patterns out of the tool input/output before handing
  // them to the hook's child-process environment. Without this, a tool
  // call that e.g. read a `.env` file (slipped past the sensitive-file
  // guard) or returned an API response containing a key would land
  // verbatim in `SIDECAR_INPUT` / `SIDECAR_OUTPUT`, and every subprocess
  // the hook spawns inherits those env vars.
  const input_str = JSON.stringify(input);
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    SIDECAR_TOOL: sanitizeEnvValue(toolName),
    SIDECAR_INPUT: sanitizeEnvValue(redactSecrets(input_str)),
  };
  if (output !== undefined) {
    env.SIDECAR_OUTPUT = sanitizeEnvValue(redactSecrets(output.slice(0, 10_000)));
  }

  const result = await runSpawnedHook({
    command,
    cwd,
    env,
    label: `hook:${phase}:${toolName}`,
    initialTimeoutMs: 15_000,
  });

  if (result.exitCode !== 0 || result.timedOut) {
    const msg = result.timedOut
      ? `Hook timed out after ${result.exitCode === null ? '15s' : 'inactivity'}`
      : `Hook failed with exit code ${result.exitCode}`;
    logger.warn(`[SideCar] Hook ${phase}:${toolName} failed: ${msg}`);
    return phase === 'pre' ? msg : undefined;
  }

  return undefined;
}
