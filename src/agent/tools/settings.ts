import { redactSecrets as patternRedact } from '../securityScanner.js';
import { workspace, ConfigurationTarget, extensions } from 'vscode';
import type { ToolDefinition } from '../../ollama/types.js';
import { formatToolError, type RegisteredTool } from './shared.js';
import { BUILT_IN_BACKEND_PROFILES, applyBackendProfile } from '../../config/settings.js';

// Settings tools: read / modify SideCar's own VS Code configuration from
// within an agent turn. The two mutating tools (`switch_backend`,
// `update_setting`) ship with `alwaysRequireApproval: true` in the
// registry, so every call surfaces a modal regardless of approval mode
// or per-tool permission overrides. Nothing about the user's durable
// config changes without an explicit click.
//
// The denylist below is a structural block on top of the approval gate:
// even if the user clicks Allow, these keys stay off-limits. They are
// keys where "allow once, forever" semantics would let a prompt-injected
// agent escalate privileges, bypass security controls, or redirect
// network traffic in a way the user would not reasonably consent to on
// a per-call basis.

/**
 * Setting keys that `update_setting` refuses to touch, grouped by concern:
 *
 *   - secrets           : API keys live in SecretStorage; never exposed
 *   - backend identity  : use `switch_backend` (vetted profile list)
 *   - self-escalation   : tool permissions, custom tools/modes, MCP
 *                         servers, hooks — any of these let the agent
 *                         grant itself new abilities or run arbitrary
 *                         commands on future turns
 *   - exfiltration/prompt: outbound allowlist, system prompt override,
 *                         arbitrary context paths
 *
 * Adding a new security-sensitive setting? Add it here AND update the
 * denylist regression test so the block is intentional.
 */
const DENIED_SETTING_KEYS: ReadonlySet<string> = new Set([
  // secrets
  'apiKey',
  'fallbackApiKey',
  // backend identity — use switch_backend
  'baseUrl',
  'fallbackBaseUrl',
  'provider',
  'delegateTask.workerBaseUrl',
  'delegateTask.maxIterations',
  // self-escalation: permissions, custom executables, hooks
  'toolPermissions',
  'hooks',
  'eventHooks',
  'scheduledTasks',
  'customTools',
  'customModes',
  'mcpServers',
  // exfiltration and base-prompt overrides
  'outboundAllowlist',
  'systemPrompt',
  'pinnedContext',
  'workspaceRoots',
  // more secrets
  'webSearch.apiKey',
  'zotero.apiKey',
  'mcpServer.authToken',
  'databases.profiles',
  // hosts that receive credentials or fetched data
  'zotero.baseUrl',
  'voice.transcriptionUrl',
  'webSearch.connectivityCheckUrl',
  'contextProviders',
  'visualVerify.allowedDomains',
  // programs SideCar would run
  'visualVerify.browserPath',
  'regressionGuards',
  // the agent's own approval level, isolation and guards
  'agentMode',
  'sandbox.enabled',
  'injectionGuard.enabled',
  'mcpDelegation.enabled',
  'mcpDelegation.allowedServers',
  'mcpServer.enabled',
  'mcpServer.requireAuth',
  'skills.trustedRegistries',
]);

/**
 * Denied keys AND their parents: updating `mcpServer` writes the whole object,
 * `mcpServer.authToken` included. And their children, for object settings.
 */
function isDenied(key: string): boolean {
  for (const d of DENIED_SETTING_KEYS) {
    if (key === d || d.startsWith(key + '.') || key.startsWith(d + '.')) return true;
  }
  return false;
}

/** Exposed for the denylist regression test. */
export function getDeniedSettingKeys(): ReadonlySet<string> {
  return DENIED_SETTING_KEYS;
}

// ---------------------------------------------------------------------------
// switch_backend
// ---------------------------------------------------------------------------

export const switchBackendDef: ToolDefinition = {
  name: 'switch_backend',
  nondeterministicOutput: true,
  description:
    'Switch SideCar to a different built-in backend profile. Always requires user approval. ' +
    'Use when the user asks to change the overall backend or provider family ("switch to Claude", "use local Ollama"). ' +
    'Not for changing the model within a backend — use `update_setting` with key "model" for that. ' +
    'Not for switching to a custom OpenAI-compatible endpoint — that requires changing `baseUrl` + `provider` + `model` together, which is deliberately not exposed and must be done manually by the user. ' +
    'If the target profile has no stored API key, the tool reports that so the user can run "SideCar: Set API Key" before retrying. ' +
    'Example: `switch_backend(profile="anthropic")`.',
  input_schema: {
    type: 'object',
    properties: {
      profile: {
        type: 'string',
        enum: ['local-ollama', 'anthropic', 'openai'],
        description:
          'Backend profile ID: "local-ollama" (free, private, requires Ollama running locally), "anthropic" (Claude via the Anthropic API, pay-per-token, needs API key), or "openai" (GPT models via the OpenAI API, pay-per-token, needs API key).',
      },
    },
    required: ['profile'],
  },
};

export async function switchBackend(input: Record<string, unknown>): Promise<string> {
  const profileId = (input.profile as string) || '';
  if (!profileId) return 'Error: profile id is required.';
  const profile = BUILT_IN_BACKEND_PROFILES.find((p) => p.id === profileId);
  if (!profile) {
    const known = BUILT_IN_BACKEND_PROFILES.map((p) => p.id).join(', ');
    return `Unknown backend profile "${profileId}". Known profiles: ${known}.`;
  }
  try {
    const result = await applyBackendProfile(profile);
    return result.message;
  } catch (err) {
    return `Failed to switch backend: ${formatToolError(err)}`;
  }
}

// ---------------------------------------------------------------------------
// get_setting
// ---------------------------------------------------------------------------

export const getSettingDef: ToolDefinition = {
  name: 'get_setting',
  nondeterministicOutput: true,
  description:
    'Read a SideCar setting, or find one by topic. ' +
    'Use when the user asks "what is my current X", and to find the exact key before calling `update_setting`. ' +
    'Only SideCar settings are covered, not other VS Code settings. Secrets are shown as [redacted]. ' +
    'Example: `get_setting(search="context window")`, `get_setting(key="dailyBudget")`.',
  input_schema: {
    type: 'object',
    properties: {
      key: {
        type: 'string',
        description: 'Exact setting key without the "sidecar." prefix, e.g. "ollama.numCtx".',
      },
      search: {
        type: 'string',
        description: 'Words to look for in setting names and descriptions. Use this when you do not know the key.',
      },
    },
    required: [],
  },
};

// ---------------------------------------------------------------------------
// The contributed settings, from the extension's manifest
// ---------------------------------------------------------------------------

interface SettingInfo {
  key: string;
  type: string[];
  default: unknown;
  description: string;
}

/** Every setting in package.json, or null when the manifest can't be read (no extension host). */
function contributedSettings(): Map<string, SettingInfo> | null {
  const manifest = extensions?.getExtension('nedonatelli.sidecar-ai')?.packageJSON as
    | { contributes?: { configuration?: unknown } }
    | undefined;
  const configuration = manifest?.contributes?.configuration;
  if (!configuration) return null;
  const out = new Map<string, SettingInfo>();
  for (const section of [configuration].flat() as Array<{ properties?: Record<string, Record<string, unknown>> }>) {
    for (const [fullKey, prop] of Object.entries(section.properties ?? {})) {
      const key = stripPrefix(fullKey);
      out.set(key, {
        key,
        type: [prop.type ?? []].flat() as string[],
        default: prop.default,
        description: String(prop.markdownDescription ?? prop.description ?? ''),
      });
    }
  }
  return out;
}

/** Models copy the full key from settings.json; both forms name the same setting. */
function stripPrefix(key: string): string {
  return key.trim().replace(/^sidecar\./, '');
}

const MAX_SEARCH_RESULTS = 10;

/** Whole words, so "mode" does not find every "model" setting. `numCtx`, `num_ctx` and `num.ctx` read alike. */
function wordsOf(text: string): Set<string> {
  const words = text
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 1);
  return new Set(words.map((w) => (w.length > 3 ? w.replace(/s$/, '') : w)));
}

/** Settings matching the most words of `query`, name matches first. */
function findSettings(settings: Map<string, SettingInfo>, query: string, needAllWords = false): SettingInfo[] {
  const words = [...wordsOf(query)];
  return [...settings.values()]
    .map((info) => {
      const name = wordsOf(info.key);
      const text = wordsOf(info.description);
      const matched = words.filter((w) => name.has(w) || text.has(w)).length;
      const inName = words.filter((w) => name.has(w)).length;
      return { info, matched, inName };
    })
    .filter((r) => r.matched > 0 && (!needAllWords || r.matched === words.length))
    .sort((x, y) => y.matched - x.matched || y.inName - x.inName)
    .slice(0, MAX_SEARCH_RESULTS)
    .map((r) => r.info);
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function describeSetting(info: SettingInfo): string {
  const show = (v: unknown) => clip(JSON.stringify(redactSecrets(v, info.key.split('.').pop())) ?? 'null', 80);
  const value = workspace.getConfiguration('sidecar').get(info.key) ?? info.default;
  const locked = isDenied(info.key) ? ', only the user can change it' : '';
  return (
    `- ${info.key} = ${show(value)} (${info.type.join(' or ') || 'any'}, default ${show(info.default)}${locked}): ` +
    clip(info.description.split('\n')[0], 220)
  );
}

/**
 * The answer for a key that is not a setting: say so, and offer the nearest
 * ones. Only those matching every word of the key: offered "model" settings for
 * `turboMode`, models changed one of them instead of reporting back.
 */
function noSuchSetting(settings: Map<string, SettingInfo>, key: string): string {
  const near = findSettings(settings, key, true).slice(0, 5);
  return (
    `No such setting: "sidecar.${key}". ` +
    (near.length > 0
      ? `Closest matches:\n${near.map(describeSetting).join('\n')}`
      : 'Nothing similar exists either. Tell the user; do not change a different setting instead.')
  );
}

/**
 * A setting name that holds a credential. Matched on the LAST segment of a
 * dotted key and on every nested field name, because secrets are not only
 * top-level: `webSearch.apiKey`, `zotero.apiKey`, `mcpServer.authToken`, and
 * the `env` of an MCP server entry all hold one. get_setting needs no approval
 * and its result goes to the model provider, so a miss here is a leak.
 */
const SECRET_NAME = /(api[-_]?key|token|secret|password|passwd|credential|private[-_]?key|auth)$/i;
/** Fields whose VALUES are environment or header maps -- every entry may be a secret. */
const SECRET_MAPS = new Set(['env', 'headers']);
/** `scheme://user:password@host` -- connection strings in database profiles. */
const URL_PASSWORD = /(\w[\w+.-]*:\/\/[^\s:@/]+:)[^\s@/]+@/g;

const REDACTED = '[redacted]';
/** A credential in a URL's query string (`?api_key=...`, `&token=...`). */
const URL_QUERY_SECRET =
  /([?&](?:api[-_]?key|key|token|access[-_]?token|auth|secret|password|sig|signature)=)[^&#\s]+/gi;
/** An `Authorization: Bearer x` / `X-Api-Key: x` header passed as one string. */
const HEADER_SECRET = /^(\s*(?:authorization|proxy-authorization|x-[\w-]*(?:key|token|secret)|api[-_]?key)\s*:\s*).+$/i;
/** A command-line flag whose NEXT argument is a credential (`--api-key X`, `--header "Authorization: ..."`). */
const SECRET_FLAG = /^--?(?:api[-_]?key|token|access[-_]?token|secret|password|auth|header|bearer)$/i;

function redactString(value: string): string {
  if (HEADER_SECRET.test(value)) return value.replace(HEADER_SECRET, `$1${REDACTED}`);
  return patternRedact(
    value
      .replace(URL_PASSWORD, `$1${REDACTED}@`)
      .replace(URL_QUERY_SECRET, `$1${REDACTED}`)
      // `--api-key=X` in a single argument
      .replace(/^(--?(?:api[-_]?key|token|access[-_]?token|secret|password|auth)=).+$/i, `$1${REDACTED}`),
  );
}

function redactSecrets(value: unknown, name = ''): unknown {
  if (typeof value === 'string') {
    // A credential is a string; `requireAuth: true` under the same name is not.
    if (SECRET_NAME.test(name) && value !== '') return REDACTED;
    return redactString(value);
  }
  if (Array.isArray(value)) {
    // MCP server `args`: the value after a credential flag is the credential.
    return value.map((v, i) =>
      i > 0 && typeof value[i - 1] === 'string' && SECRET_FLAG.test(value[i - 1] as string) && typeof v === 'string'
        ? REDACTED
        : redactSecrets(v),
    );
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (SECRET_MAPS.has(k) && v && typeof v === 'object') {
        out[k] = Object.fromEntries(Object.keys(v).map((ek) => [ek, REDACTED]));
      } else {
        out[k] = redactSecrets(v, k);
      }
    }
    return out;
  }
  return value;
}

export async function getSetting(input: Record<string, unknown>): Promise<string> {
  const key = stripPrefix(typeof input.key === 'string' ? input.key : '');
  const settings = contributedSettings();
  if (!key) {
    const search = typeof input.search === 'string' ? input.search.trim() : '';
    if (!search) return 'Error: a setting key is required, or `search` words to find one.';
    if (!settings) return 'Error: settings cannot be searched here. Pass an exact key.';
    const found = findSettings(settings, search);
    if (found.length === 0) return `No setting matches "${search}". Try other words.`;
    const list = found.map(describeSetting).join('\n');
    if (findSettings(settings, search, true).length > 0) return `Settings matching "${search}":\n${list}`;
    // Listed as plain matches, the "mode" settings found for `turboMode` got one of them changed instead.
    return (
      `No setting matches all of "${search}". If the user named that setting, it does not exist: ` +
      `tell them, and do not change a different one instead.\nThese match only some of the words:\n${list}`
    );
  }
  if (key === 'apiKey' || key === 'fallbackApiKey') {
    return `Error: "${key}" is a secret and cannot be read via this tool. API keys live in VS Code's SecretStorage.`;
  }
  // version lives in the extension manifest, not in VS Code configuration
  if (key === 'version') {
    const ext = extensions.getExtension('nedonatelli.sidecar-ai');
    const version = ext?.packageJSON?.version as string | undefined;
    return version ? `sidecar.version = "${version}"` : 'sidecar.version is unavailable (extension context not found).';
  }
  const cfg = workspace.getConfiguration('sidecar');
  const value = cfg.get(key) ?? settings?.get(key)?.default;
  if (value === undefined) {
    // A contributed key always has a value, its default, so this one doesn't exist.
    if (settings && !settings.has(key)) return noSuchSetting(settings, key);
    return `Setting "sidecar.${key}" is not configured (no value at any scope).`;
  }
  return `sidecar.${key} = ${JSON.stringify(redactSecrets(value, key.split('.').pop()))}`;
}

// ---------------------------------------------------------------------------
// update_setting
// ---------------------------------------------------------------------------

export const updateSettingDef: ToolDefinition = {
  name: 'update_setting',
  nondeterministicOutput: true,
  description:
    'Update a SideCar configuration setting at user (global) scope. Always requires user approval — every call surfaces a modal regardless of the active approval mode. ' +
    'Use when the user explicitly asks to change a setting ("bump the daily budget to $20", "change the context length to 64k", "make the chat compact"). ' +
    'If you are not sure of the key, find it first with `get_setting(search="...")`. ' +
    'Not for switching backends — use `switch_backend`. Not for temporary tweaks — changes persist across sessions. ' +
    'Security-sensitive keys (API keys, permissions, hooks, MCP servers, system prompt, backend URLs) are refused even if approved. ' +
    'If the setting the user named does not exist, say so; do not change a different one instead.',
  input_schema: {
    type: 'object',
    properties: {
      key: {
        type: 'string',
        description: 'Exact setting key without the "sidecar." prefix, e.g. "ollama.numCtx".',
      },
      value: {
        description:
          'New value. Type depends on the setting: boolean for feature flags, number for limits, string for enums, arrays or objects for structured settings. Pass null to clear a setting that accepts it.',
      },
    },
    required: ['key', 'value'],
  },
};

/**
 * `value` has no type in the tool schema, so a model may send 65536 as "65536".
 * VS Code stores whatever it is given, and a string where a number belongs is
 * not read back as one.
 */
function asSettingType(value: unknown, types: string[]): unknown {
  if (typeof value !== 'string' || types.includes('string')) return value;
  const text = value.trim();
  if ((types.includes('number') || types.includes('integer')) && text !== '' && Number.isFinite(Number(text))) {
    return Number(text);
  }
  if (types.includes('boolean') && /^(true|false)$/i.test(text)) return text.toLowerCase() === 'true';
  if (types.includes('null') && text === 'null') return null;
  return value;
}

export async function updateSetting(input: Record<string, unknown>): Promise<string> {
  const key = stripPrefix(typeof input.key === 'string' ? input.key : '');
  if (!key) return 'Error: setting key is required.';
  if (isDenied(key)) {
    return (
      `Refusing to update "sidecar.${key}" — this setting is on the security denylist ` +
      `(secrets, backend identity, tool permissions, arbitrary command execution, or exfiltration controls). ` +
      `Ask the user to change it manually via VS Code settings if they really want it changed.`
    );
  }
  if (!('value' in input) || input.value === undefined) {
    return 'Error: setting value is required (use null if the setting accepts clearing).';
  }
  const settings = contributedSettings();
  const info = settings?.get(key);
  if (settings && !info) return `${noSuchSetting(settings, key)}\nNothing was changed.`;
  const value = asSettingType(input.value, info?.type ?? []);
  const cfg = workspace.getConfiguration('sidecar');
  try {
    await cfg.update(key, value, ConfigurationTarget.Global);
    const scopes = cfg.inspect?.(key);
    const override = scopes?.workspaceFolderValue ?? scopes?.workspaceValue;
    if (override !== undefined) {
      return (
        `Updated sidecar.${key} = ${JSON.stringify(value)} at user scope, but it has NO EFFECT in this workspace: ` +
        `the workspace settings (.vscode/settings.json or the .code-workspace file) set it to ` +
        `${JSON.stringify(redactSecrets(override, key.split('.').pop()))}. ` +
        `Tell the user to change or remove it there.`
      );
    }
    return `Updated sidecar.${key} = ${JSON.stringify(value)} at user scope. Change is persistent across sessions.`;
  } catch (err) {
    return `Failed to update sidecar.${key}: ${formatToolError(err)}`;
  }
}

// `alwaysRequireApproval: true` on the two mutating tools ensures the
// user sees a modal even in autonomous mode and even when
// `toolPermissions` sets them to `allow` — the user's durable
// configuration never changes without an explicit click.
export const settingsTools: RegisteredTool[] = [
  { definition: getSettingDef, executor: getSetting, requiresApproval: false },
  {
    definition: switchBackendDef,
    executor: switchBackend,
    requiresApproval: true,
    alwaysRequireApproval: true,
  },
  {
    definition: updateSettingDef,
    executor: updateSetting,
    requiresApproval: true,
    alwaysRequireApproval: true,
  },
];
