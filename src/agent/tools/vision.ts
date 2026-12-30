/**
 * Vision tools — Screenshot-in-the-Loop visual verification.
 *
 * screenshot_page      — capture a URL as PNG via Playwright headless Chromium.
 * analyze_screenshot   — cheap heuristic pre-filter + VLM vision verdict.
 * open_in_browser      — open a URL in VS Code's Simple Browser panel.
 * run_playwright_code  — execute arbitrary Playwright TypeScript (always requires approval).
 */

import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { commands, Uri, env } from 'vscode';
import { resizePngBuffer } from './pngUtils.js';
import { getConfig } from '../../config/settings.js';
import { launchBrowser } from './browserLaunch.js';
import { urlBlockReason, fetchGuarded } from '../../util/netGuard.js';
import { getRoot, resolveWorkspaceReadPath } from './shared.js';
import { getOllamaVisionSupport, cachedOllamaVisionSupport } from '../../ollama/ollamaBackend.js';
import { detectProvider } from '../../config/settings/backends.js';
import { checkWorkspaceConfigTrust } from '../../config/workspaceTrust.js';
import type { RegisteredTool, ToolExecutorContext } from './shared.js';
import type { SideCarConfig } from '../../config/settings.js';
import type { ImageContentBlock } from '../../ollama/types.js';
import {
  ensureScreenshotsDir,
  urlSlug,
  validateCssSelector,
  validateScreenshotUrl,
  screenshotUrlBlockReason,
  cheapScreenshotChecks,
  hasVisionSupport,
  checkVisionRateLimit,
  MAX_VLM_PIXELS,
  MAX_VIEWPORT_WIDTH,
  MAX_VIEWPORT_HEIGHT,
  MAX_CRITERIA_LENGTH,
  BORDERLINE_CONFIDENCE,
  RATE_LIMIT_SCREENSHOT,
  RATE_LIMIT_ANALYZE,
} from './visionHelpers.js';

// Pure helpers (validation, rate limiting, image heuristics) live in
// visionHelpers.ts; re-exported here so the historical `./vision.js` import
// surface (used by vision.test.ts) is unchanged.
export * from './visionHelpers.js';

// ---------------------------------------------------------------------------
// screenshot_page
// ---------------------------------------------------------------------------

/**
 * What to tell the model when a screenshot fails after the browser started.
 * Nothing listening is the commonest case -- the dev server is not up, or is on
 * another port -- so it gets a pointed message; anything else, its first line.
 */
export function describeScreenshotFailure(url: string, err: unknown): string {
  const first = (err instanceof Error ? err.message : String(err)).split('\n')[0];
  if (/ERR_CONNECTION_REFUSED|ERR_NAME_NOT_RESOLVED|ERR_ADDRESS_UNREACHABLE/.test(first)) {
    return `Error: could not load ${url}: ${first}. Nothing answered at that address -- is the dev server running, and on that port?`;
  }
  return `Error: screenshot_page failed: ${first}`;
}

async function screenshotPage(input: Record<string, unknown>, _context?: ToolExecutorContext): Promise<string> {
  const url = input.url as string | undefined;
  if (!url) return 'Error: url is required';

  const rateLimitErr = checkVisionRateLimit('screenshot_page', RATE_LIMIT_SCREENSHOT);
  if (rateLimitErr) return rateLimitErr;

  const cfg = _context?.config ?? getConfig();
  const allowedHosts = cfg.visualVerifyAllowedDomains;
  const urlError = validateScreenshotUrl(url, allowedHosts) ?? (await screenshotUrlBlockReason(url, allowedHosts));
  if (urlError) return urlError;

  const selector = input.selector as string | undefined;
  const waitForRaw = (input.wait_for as string | undefined) ?? 'load';
  const viewportRaw = input.viewport as { width?: number; height?: number } | undefined;

  // Validate selectors before launching the browser so we fail fast on bad input.
  if (selector) {
    const selErr = validateCssSelector(selector);
    if (selErr) return selErr;
  }
  if (waitForRaw.startsWith('selector:')) {
    const selErr = validateCssSelector(waitForRaw.slice('selector:'.length));
    if (selErr) return selErr;
  }

  // Dynamic require — playwright-core is an optional external dep excluded from
  // the bundle. Using require() rather than import() avoids the compile-time
  // module-resolution check that fires even with `as any` on dynamic imports.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let playwright: any;
  try {
    playwright = require('playwright-core') as unknown;
  } catch {
    // It ships in the .vsix (scripts/verify-package.mjs requires it), so this
    // means a damaged install or a dev build without dependencies.
    return 'Error: playwright-core could not be loaded. It ships with SideCar, so the installation may be damaged — reinstall the SideCar extension (or run `npm install` in a development checkout), then restart VS Code.';
  }

  const screenshotsDir = await ensureScreenshotsDir(_context);
  const timestamp = Date.now();
  const slug = urlSlug(url);
  const outputPath = path.join(screenshotsDir, `${timestamp}-${slug}.png`);

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let browser: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let page: any;

  try {
    try {
      // Not just Playwright's own Chromium, which playwright-core does not ship:
      // 'auto' falls back to an installed Chrome or Edge. See browserLaunch.ts.
      ({ browser } = await launchBrowser(playwright, {
        browser: cfg.visualVerifyBrowser ?? 'auto',
        browserPath: cfg.visualVerifyBrowserPath ?? '',
      }));
    } catch (launchErr) {
      return `Error: ${launchErr instanceof Error ? launchErr.message : String(launchErr)}`;
    }
    page = await browser.newPage();
    // Every request the page makes -- navigations, subframes, subresources and
    // scripted fetches -- is made HERE, through the guarded fetch, and handed
    // back to the browser. Letting the browser continue a checked request let
    // it resolve the name again (DNS rebinding) and follow redirects unchecked.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await page.route('**/*', async (route: any) => {
      const req = route.request();
      const reqUrl: string = req.url();
      if (!/^https?:/i.test(reqUrl)) return route.continue(); // data:, blob: -- no network
      try {
        const res = await fetchGuarded(reqUrl, {
          method: req.method(),
          headers: req.headers(),
          body: req.postDataBuffer() ?? undefined,
          allowedHosts,
          maxRedirects: 5,
          maxBytes: 20 * 1024 * 1024,
          timeoutMs: 30_000,
        });
        return route.fulfill({ status: res.status, headers: res.headers, body: res.body });
      } catch {
        return route.abort('blockedbyclient');
      }
    });

    const width = Math.min(viewportRaw?.width ?? 1280, MAX_VIEWPORT_WIDTH);
    const height = Math.min(viewportRaw?.height ?? 800, MAX_VIEWPORT_HEIGHT);
    await page.setViewportSize({ width, height });

    // Determine waitUntil strategy
    let waitUntil: string = 'load';
    let extraWaitMs = 0;
    if (waitForRaw === 'networkidle') {
      waitUntil = 'networkidle';
    } else if (waitForRaw === 'domcontentloaded') {
      waitUntil = 'domcontentloaded';
    } else if (/^\d+$/.test(waitForRaw)) {
      extraWaitMs = Math.min(parseInt(waitForRaw, 10), 30_000);
    }
    // selector:<css> handled below after navigation

    const response = await page.goto(url, { waitUntil, timeout: 30000 });
    // Redirect hops are followed without passing through the route handler,
    // so walk the chain: a public URL that 302s to the metadata service must
    // not be captured.
    for (let req = response?.request(); req; req = req.redirectedFrom()) {
      const why = await urlBlockReason(req.url(), allowedHosts);
      if (why) return `Error: the page redirected to a blocked address (${why}); no screenshot was taken.`;
    }

    if (extraWaitMs > 0) {
      await page.waitForTimeout(extraWaitMs);
    }

    if (waitForRaw.startsWith('selector:')) {
      const sel = waitForRaw.slice('selector:'.length);
      await page.waitForSelector(sel, { timeout: 10000 });
    }

    if (selector) {
      await page.locator(selector).screenshot({ path: outputPath });
    } else {
      await page.screenshot({ path: outputPath, fullPage: false });
    }
  } catch (err) {
    // A page that will not load, a selector that never appears, a failed
    // capture: answer with what happened instead of throwing. This had no catch
    // at all -- unnoticed while the launch itself always failed, since
    // playwright-core ships no browser and nothing else was tried.
    return describeScreenshotFailure(url, err);
  } finally {
    try {
      await page?.close();
    } catch {
      /* ignore */
    }
    try {
      await browser?.close();
    } catch {
      /* ignore */
    }
  }

  return `Screenshot saved: ${outputPath}`;
}

// ---------------------------------------------------------------------------
// analyze_screenshot
// ---------------------------------------------------------------------------

const IMAGE_MEDIA_TYPES: Record<string, ImageContentBlock['source']['media_type']> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

/**
 * Read an image into a base64 content block for a vision model, downsampling a
 * PNG over the pixel budget. The media type comes from the extension; an
 * unknown one is sent as PNG.
 */
async function readImageBlock(imagePath: string): Promise<ImageContentBlock> {
  const raw = await fs.promises.readFile(imagePath);
  const data = resizePngBuffer(raw, MAX_VLM_PIXELS).toString('base64');
  const mediaType = IMAGE_MEDIA_TYPES[path.extname(imagePath).toLowerCase()] ?? 'image/png';
  return { type: 'image', source: { type: 'base64', media_type: mediaType, data } };
}

/**
 * Whether `model` accepts images, from what is already known and with no
 * request: Ollama's cached `/api/show` answer, else the name list. The tool
 * catalog is built synchronously, so this is what decides whether view_image
 * is offered (#669).
 */
export function modelReportsVision(cfg: Partial<Pick<SideCarConfig, 'baseUrl' | 'provider' | 'model'>>): boolean {
  // Null-safe: the catalog gates run on minimal configs in tests.
  if (!cfg.model) return false;
  if (cfg.baseUrl && detectProvider(cfg.baseUrl, cfg.provider ?? 'auto') === 'ollama') {
    const cached = cachedOllamaVisionSupport(cfg.baseUrl, cfg.model);
    if (cached !== null) return cached;
  }
  return hasVisionSupport(cfg.model);
}

/**
 * Whether `model` accepts images. On Ollama, its own answer: `/api/show` lists
 * `vision` in a model's capabilities (#669). The name list stays as the
 * fallback for other backends and for an Ollama that reports nothing; alone
 * it refused current local vision models such as qwen3.8.
 */
export async function modelSupportsVision(
  model: string,
  config: Pick<SideCarConfig, 'baseUrl' | 'provider'>,
): Promise<boolean> {
  if (detectProvider(config.baseUrl, config.provider) === 'ollama') {
    const reported = await getOllamaVisionSupport(config.baseUrl, model).catch(() => null);
    if (reported !== null) return reported;
  }
  return hasVisionSupport(model);
}

async function analyzeScreenshot(input: Record<string, unknown>, context?: ToolExecutorContext): Promise<string> {
  const rawPath = input.image_path as string | undefined;
  const criteria = input.criteria as string | undefined;
  if (!rawPath) return 'Error: image_path is required';
  if (!criteria) return 'Error: criteria is required';
  if (criteria.length > MAX_CRITERIA_LENGTH) {
    return `Error: criteria exceeds ${MAX_CRITERIA_LENGTH}-character limit (got ${criteria.length}). Split into multiple analyze_screenshot calls.`;
  }

  const rateLimitErr = checkVisionRateLimit('analyze_screenshot', RATE_LIMIT_ANALYZE);
  if (rateLimitErr) return rateLimitErr;

  const config = context?.config ?? getConfig();

  const root = getRoot();
  if (!root) {
    throw new Error('no workspace is open. Open a project folder before using analyze_screenshot.');
  }
  // Workspace-relative or absolute inside the workspace, with read_file's
  // containment and credential rules (#669; read_file has taken absolute
  // paths since #651). Throws, so a refused path is recorded as an error.
  const imagePath = resolveWorkspaceReadPath(rawPath, root);

  if (config.visualVerifyCheapChecksOnly) {
    const preFilterResult = await cheapScreenshotChecks(imagePath);
    if (preFilterResult) {
      return `Visual check failed (pre-filter): ${preFilterResult}\n\n{"pass":false,"issues":["${preFilterResult.replace(/"/g, '\\"')}"]}`;
    }
    return `Pre-filter passed (cheap checks only — VLM analysis skipped).\n\n{"pass":true,"issues":[]}`;
  }

  // Run cheap pre-filter first — fail fast without a VLM call.
  const preFilterFailure = await cheapScreenshotChecks(imagePath);
  if (preFilterFailure) {
    return `Visual check failed (pre-filter, no VLM call): ${preFilterFailure}\n\n{"pass":false,"issues":["${preFilterFailure.replace(/"/g, '\\"')}"]}`;
  }

  // Determine which model to use for vision analysis.
  const modelOverride = (input.model as string | undefined) || config.visualVerifyVlm || undefined;
  const activeModel = modelOverride ?? config.model;

  if (!(await modelSupportsVision(activeModel, config))) {
    return (
      `Error: the current model "${activeModel}" does not appear to support vision. ` +
      `Set sidecar.visualVerify.vlm to a vision-capable model (e.g. "claude-sonnet-4-6", "gpt-4o", "llava") ` +
      `or switch to a vision-capable backend.`
    );
  }

  let imageBlock: ImageContentBlock;
  try {
    imageBlock = await readImageBlock(imagePath);
  } catch (err) {
    return `Error reading image file: ${String(err)}`;
  }

  const systemPrompt =
    'You are a visual verification assistant. Analyze the provided screenshot against the stated criteria. ' +
    'Respond ONLY with a JSON object: { "pass": boolean, "confidence": number, "issues": string[] }. ' +
    '"pass" is true when all criteria are met. ' +
    '"confidence" is a number 0.0–1.0: 1.0 = completely certain, 0.5 = borderline/ambiguous, 0.0 = completely uncertain. ' +
    '"issues" is an empty array when pass is true, ' +
    'or a list of specific, actionable problem descriptions when pass is false. ' +
    'Be precise: name the exact visual element that fails and describe what is wrong.';

  const userPrompt = `Criteria to verify:\n${criteria}`;

  // Use the client from context if available, otherwise fall back to the
  // process-wide client. We make a direct vision call on its own client.
  const client = context?.client;
  if (!client) {
    return 'Error: no SideCarClient available in tool context. This tool requires an active agent session.';
  }

  let raw: string;
  try {
    raw = await client.completeWithOverrides(
      systemPrompt,
      [{ role: 'user', content: [imageBlock, { type: 'text', text: userPrompt }] }],
      modelOverride,
      512,
      context?.signal ?? new AbortController().signal,
    );
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') return 'Analysis aborted.';
    return `Error calling VLM for vision analysis: ${String(err)}`;
  }

  // Parse the verdict. The model should return JSON but may wrap it in markdown.
  const jsonMatch = raw.match(/\{[\s\S]*\}/);
  if (!jsonMatch) {
    return `VLM response could not be parsed as JSON. Raw response:\n${raw}`;
  }

  let verdict: { pass: boolean; confidence: number; issues: string[] };
  try {
    const parsed = JSON.parse(jsonMatch[0]) as { pass: boolean; confidence: unknown; issues: unknown };
    // Normalise issues: the model occasionally returns a plain string.
    const rawIssues = parsed.issues;
    const issues: string[] = Array.isArray(rawIssues)
      ? (rawIssues as unknown[]).map(String)
      : typeof rawIssues === 'string'
        ? [rawIssues]
        : [];
    // confidence defaults to 0.9 when the model omits it (pre-prompt models).
    const confidence = typeof parsed.confidence === 'number' ? Math.max(0, Math.min(1, parsed.confidence)) : 0.9;
    verdict = { pass: Boolean(parsed.pass), confidence, issues };
  } catch {
    return `VLM response JSON parse error. Raw response:\n${raw}`;
  }

  const lowConfidenceTag =
    verdict.confidence < BORDERLINE_CONFIDENCE
      ? ` ⚠ low confidence (${verdict.confidence.toFixed(2)}) — verify manually`
      : '';

  const summary = verdict.pass
    ? `✓ Visual check passed${lowConfidenceTag}.`
    : `✗ Visual check failed${lowConfidenceTag} — ${verdict.issues.length} issue${verdict.issues.length === 1 ? '' : 's'}:\n${verdict.issues.map((i) => `  • ${i}`).join('\n')}`;

  return `${summary}\n\n${JSON.stringify(verdict)}`;
}

// ---------------------------------------------------------------------------
// open_in_browser
// ---------------------------------------------------------------------------

async function openInBrowser(input: Record<string, unknown>, context?: ToolExecutorContext): Promise<string> {
  const url = input.url as string | undefined;
  if (!url) return 'Error: url is required';

  const cfg = context?.config ?? getConfig();
  const urlError =
    validateScreenshotUrl(url, cfg.visualVerifyAllowedDomains) ??
    (await screenshotUrlBlockReason(url, cfg.visualVerifyAllowedDomains));
  if (urlError) return urlError;

  const uri = Uri.parse(url);
  try {
    // VS Code Simple Browser is available in VS Code 1.60+.
    await commands.executeCommand('simpleBrowser.show', uri);
    return `Opened in VS Code Simple Browser: ${url}`;
  } catch {
    // Fallback: open in the system browser via vscode.env.openExternal.
    try {
      await env.openExternal(uri);
      return `Opened in external browser: ${url}`;
    } catch (err) {
      return `Error opening URL: ${String(err)}`;
    }
  }
}

// ---------------------------------------------------------------------------
// run_playwright_code
// ---------------------------------------------------------------------------

async function runPlaywrightCode(input: Record<string, unknown>): Promise<string> {
  const script = input.script as string | undefined;
  const timeoutMs = typeof input.timeout_ms === 'number' ? Math.min(input.timeout_ms, 120_000) : 30_000;
  if (!script) return 'Error: script is required';

  // Workspace trust gate — same pattern as shell hooks and MCP servers.
  const trusted = await checkWorkspaceConfigTrust(
    'run_playwright_code',
    'run_playwright_code executes arbitrary Playwright scripts in a Node.js child process. Grant trust only for workspaces you own.',
    { modal: true },
  );
  if (trusted !== 'trusted')
    return 'Error: workspace is not trusted. Grant trust in the SideCar trust prompt to run Playwright scripts.';

  // Write script to a temp file.
  const tmpDir = path.join(os.tmpdir(), 'sidecar-playwright');
  await fs.promises.mkdir(tmpDir, { recursive: true });
  const scriptPath = path.join(tmpDir, `script-${Date.now()}.mjs`);

  // ESM specifier resolution walks up from the SCRIPT's directory, not the
  // extension host — so a bare `import ... from "playwright-core"` in the
  // temp dir finds nothing. Link the extension's node_modules next to the
  // script so the documented import actually resolves.
  try {
    const pwPkg = require.resolve('playwright-core/package.json');
    const nodeModulesRoot = path.dirname(path.dirname(pwPkg));
    const linkPath = path.join(tmpDir, 'node_modules');
    try {
      await fs.promises.symlink(nodeModulesRoot, linkPath, 'junction');
    } catch {
      // EEXIST from a prior run — the link is already in place.
    }
  } catch {
    // playwright-core not installed (optional peer) — scripts that don't
    // import it still run; ones that do get the module-not-found error.
  }

  try {
    await fs.promises.writeFile(scriptPath, script, 'utf-8');
  } catch (err) {
    return `Error writing script to temp file: ${String(err)}`;
  }

  // Transpile TypeScript to ESM with esbuild's transform API (already bundled).
  try {
    type EsbuildTransformer = { transform(src: string, opts: Record<string, unknown>): Promise<{ code: string }> };
    const esbuild = (await import('esbuild')) as unknown as EsbuildTransformer;
    const result = await esbuild.transform(script, { loader: 'ts', format: 'esm', target: 'node18' });
    await fs.promises.writeFile(scriptPath, result.code, 'utf-8');
  } catch {
    // If esbuild isn't available as a module (shouldn't happen since it's
    // used for bundling), fall through and try running the raw script.
  }

  return new Promise((resolve) => {
    const { spawn } = require('child_process') as typeof import('child_process');

    // Whitelist safe env vars — never expose API keys or credentials to
    // LLM-generated scripts. Only the vars needed to locate binaries and
    // temporary directories are forwarded.
    const safeEnvKeys = ['PATH', 'HOME', 'TMPDIR', 'TEMP', 'TMP', 'TERM', 'LANG', 'LC_ALL'];
    const childEnv: Record<string, string> = {};
    for (const key of safeEnvKeys) {
      const val = process.env[key];
      if (val !== undefined) childEnv[key] = val;
    }

    const ac = new AbortController();
    const killTimer = setTimeout(() => ac.abort(), timeoutMs);

    const child = spawn(process.execPath, [scriptPath], {
      env: childEnv,
      signal: ac.signal,
    });

    const chunks: string[] = [];
    const errChunks: string[] = [];
    child.stdout?.on('data', (d: Buffer) => chunks.push(d.toString()));
    child.stderr?.on('data', (d: Buffer) => errChunks.push(d.toString()));

    child.on('close', (code: number | null, signal: string | null) => {
      clearTimeout(killTimer);
      const stdout = chunks.join('');
      const stderr = errChunks.join('');
      let result: string;
      if (signal === 'SIGTERM' || ac.signal.aborted) {
        result = `Script timed out after ${timeoutMs}ms.`;
      } else if (code !== 0) {
        result = `Script exited with code ${code}.\nstderr:\n${stderr}\nstdout:\n${stdout}`;
      } else {
        result = stdout || '(script completed with no stdout output)';
      }
      void fs.promises
        .unlink(scriptPath)
        .catch(() => {})
        .then(() => resolve(result));
    });

    child.on('error', (err: Error) => {
      clearTimeout(killTimer);
      void fs.promises.unlink(scriptPath).catch(() => {});
      resolve(`Error executing script: ${err.message}`);
    });
  });
}

// ---------------------------------------------------------------------------
// Tool registry
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// view_image
// ---------------------------------------------------------------------------

/**
 * Ask the vision model a question about an image and return its answer (#669).
 * analyze_screenshot returns only a pass/fail verdict against criteria, which
 * can't read a drawing's dimensions or a chart's values. Tool results are
 * text, so the image goes to the vision model in a call of its own, as in
 * analyze_screenshot, and the answer comes back as the result. Failures throw.
 */
async function viewImage(input: Record<string, unknown>, context?: ToolExecutorContext): Promise<string> {
  const rawPath = input.path as string | undefined;
  const question = (input.question as string | undefined)?.trim();
  if (!rawPath) throw new Error('path is required');
  if (!question) throw new Error('question is required: say what to look for or read off the image');
  if (question.length > MAX_CRITERIA_LENGTH) {
    throw new Error(
      `question exceeds ${MAX_CRITERIA_LENGTH} characters (got ${question.length}); ask one thing at a time`,
    );
  }
  const rateLimitErr = checkVisionRateLimit('view_image', RATE_LIMIT_ANALYZE);
  if (rateLimitErr) throw new Error(rateLimitErr);

  const root = getRoot();
  if (!root) throw new Error('no workspace is open. Open a project folder before using view_image.');
  const imagePath = resolveWorkspaceReadPath(rawPath, root);
  const ext = path.extname(imagePath).toLowerCase();
  if (!(ext in IMAGE_MEDIA_TYPES)) {
    throw new Error(
      `${rawPath} is not a PNG, JPEG, GIF or WebP image` + (ext === '.pdf' ? '; use read_pdf for a PDF.' : '.'),
    );
  }

  const config = context?.config ?? getConfig();
  const modelOverride = config.visualVerifyVlm || undefined;
  const activeModel = modelOverride ?? config.model;
  if (!(await modelSupportsVision(activeModel, config))) {
    throw new Error(
      `the model "${activeModel}" does not accept images. Set sidecar.visualVerify.vlm to a vision-capable model.`,
    );
  }
  const client = context?.client;
  if (!client)
    throw new Error('no SideCarClient available in tool context. This tool requires an active agent session.');

  const imageBlock = await readImageBlock(imagePath);
  const systemPrompt =
    'You are looking at an image for a coding agent that cannot see it. Answer the question about the image. ' +
    'Read text, numbers, labels, units and dimensions exactly as shown, and say where in the image they are. ' +
    'If something is unclear, cut off or not in the image, say so instead of guessing. Answer in plain text.';
  const answer = await client.completeWithOverrides(
    systemPrompt,
    [{ role: 'user', content: [imageBlock, { type: 'text', text: question }] }],
    modelOverride,
    1024,
    context?.signal ?? new AbortController().signal,
  );
  if (!answer.trim()) throw new Error(`the vision model "${activeModel}" returned an empty answer`);
  return answer.trim();
}

/**
 * Offered whenever the model accepts images, not only with
 * sidecar.visualVerify.enabled (see GATED_TOOL_GROUPS in tools.ts).
 */
export const imageTools: RegisteredTool[] = [
  {
    definition: {
      name: 'view_image',
      description:
        'Look at an image file and answer a question about it, using a vision-capable model. ' +
        'Use it to read what a picture shows: a drawing or schematic and its dimensions, a chart and its values, ' +
        'text in a screenshot, a diagram. Accepts PNG, JPEG, GIF or WebP, by workspace-relative or absolute path ' +
        'inside the workspace. For a PDF use read_pdf. ' +
        'Example: `view_image(path="docs/bracket.png", question="List every dimension on the drawing with its units.")`.',
      input_schema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Path to the image (workspace-relative or absolute)' },
          question: {
            type: 'string',
            description: 'What to look for or read off the image. Ask for exact values when you need them.',
          },
        },
        required: ['path', 'question'],
      },
      nondeterministicOutput: true,
    },
    executor: viewImage,
    requiresApproval: false,
  },
];

export const visionTools: RegisteredTool[] = [
  {
    definition: {
      name: 'screenshot_page',
      description:
        'Capture a screenshot of a URL using a headless Chromium browser (via playwright-core). ' +
        'Saves the PNG to .sidecar/screenshots/ and returns the absolute file path. ' +
        'Chain with analyze_screenshot to get a visual verdict. ' +
        'Requires playwright-core to be installed in the extension host environment. ' +
        'Example: `screenshot_page(url="http://localhost:5173", wait_for="networkidle")` → "/workspace/.sidecar/screenshots/1234-localhost.png".',
      input_schema: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'URL to capture (http://, https://, or file://)' },
          selector: {
            type: 'string',
            description: 'Optional CSS selector — screenshot only the matching element instead of the full viewport',
          },
          wait_for: {
            type: 'string',
            description:
              'Readiness condition before capturing. Options: "load" (default), "networkidle", "domcontentloaded", "selector:<css>" (wait for element), or a number of milliseconds.',
          },
          viewport: {
            type: 'object',
            description: 'Viewport size (default: 1280×800)',
            properties: {
              width: { type: 'number' },
              height: { type: 'number' },
            },
          },
        },
        required: ['url'],
      },
      nondeterministicOutput: true,
    },
    executor: screenshotPage,
    requiresApproval: false,
  },
  {
    definition: {
      name: 'analyze_screenshot',
      description:
        'Analyze a screenshot against stated visual criteria using a vision-capable model. ' +
        'Runs a fast heuristic pre-filter (blank canvas, edge clipping) before calling the VLM. ' +
        'Returns a structured verdict: { pass: boolean, issues: string[] }. ' +
        'Works on PNG/JPEG paths inside the workspace, relative or absolute — use after screenshot_page or after running a script that generates an image. To ask what an image shows, use view_image. ' +
        'Example: `analyze_screenshot(image_path="output.png", criteria="axes are labeled, no clipping, -3dB near 1kHz")`. ' +
        'Requires a vision-capable model (Claude 3+, GPT-4o, or an Ollama vision model like llava).',
      input_schema: {
        type: 'object',
        properties: {
          image_path: {
            type: 'string',
            description: 'Path to the image file inside the workspace (e.g. ".sidecar/screenshots/file.png")',
          },
          criteria: {
            type: 'string',
            description: 'Human-readable description of what the image should show (the success criteria)',
          },
          model: {
            type: 'string',
            description: 'Optional vision model override. Defaults to sidecar.visualVerify.vlm or the active model.',
          },
        },
        required: ['image_path', 'criteria'],
      },
    },
    executor: analyzeScreenshot,
    requiresApproval: false,
  },
  {
    definition: {
      name: 'open_in_browser',
      description:
        "Open a URL in VS Code's built-in Simple Browser panel so the user can see what the agent is looking at. " +
        'Falls back to the system browser if Simple Browser is unavailable. ' +
        'Use after screenshot_page for user transparency — show the same page the agent just captured. ' +
        'Example: `open_in_browser(url="http://localhost:5173")`.',
      input_schema: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'URL to open (http://, https://, or file://)' },
        },
        required: ['url'],
      },
    },
    executor: openInBrowser,
    requiresApproval: false,
  },
  {
    definition: {
      name: 'run_playwright_code',
      description:
        'Execute a Playwright TypeScript script for complex browser interactions: clicking buttons, filling forms, ' +
        'waiting for animations, then capturing screenshots. ' +
        'The script runs in a Node.js child process with playwright-core available. ' +
        'Returns stdout from the script. ' +
        'ALWAYS requires user approval regardless of agent mode — this is a code-execution tool. ' +
        'Example script: `import { chromium } from "playwright-core"; const b = await chromium.launch(); const p = await b.newPage(); await p.goto("http://localhost:5173"); await p.click("#submit"); await p.screenshot({ path: "result.png" }); await b.close();`',
      input_schema: {
        type: 'object',
        properties: {
          script: {
            type: 'string',
            description: 'Playwright TypeScript script to execute. Use playwright-core imports.',
          },
          timeout_ms: {
            type: 'number',
            description: 'Script execution timeout in milliseconds (default: 30000, max: 120000)',
          },
        },
        required: ['script'],
      },
      nondeterministicOutput: true,
    },
    executor: runPlaywrightCode,
    requiresApproval: true,
    alwaysRequireApproval: true,
  },
];
