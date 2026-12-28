#!/usr/bin/env node
// Smoke-check that a packaged .vsix (or the current package staging via `vsce ls`)
// actually contains the runtime dependencies SideCar loads at activation. Guards
// against the failure mode where `--no-dependencies` or an over-broad .vscodeignore
// ships an extension whose tree-sitter / embedding / vision features silently break.
//
// Usage:
//   node scripts/verify-package.mjs [path/to/extension.vsix]
// With no argument it inspects what `vsce ls` would package.

import { execSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { checkPackagePlatforms, GPU_PROVIDER_RE, targetToPlatformDir } from './lib/onnxPlatforms.mjs';

const vsixPath = process.argv[2];
// Optional vsce target (e.g. linux-x64). With it, the sharp check is for the
// TARGET's platform (not the host's, so a foreign .vsix can be checked from any
// machine) and the package must carry ONLY that platform's onnxruntime
// binaries. Passed by publish.yml; omitted for a local `npm run verify:package`.
const target = process.argv[3];

/**
 * List the file names inside a .vsix (a ZIP) by reading its central directory
 * natively — no external `tar`/`unzip`. `tar -tf` only reads ZIPs with bsdtar
 * (macOS/Windows runners); GNU tar on the Linux runners rejects it ("not a tar
 * archive"), which silently broke the linux-x64 / linux-arm64 publish legs.
 */
function listZipEntries(path) {
  const buf = readFileSync(path);
  // End of Central Directory record: signature 0x06054b50, within the last
  // ~64KB (max comment length). Scan backwards for it.
  const EOCD_SIG = 0x06054b50;
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0; i--) {
    if (buf.readUInt32LE(i) === EOCD_SIG) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error(`${path} is not a valid ZIP (no end-of-central-directory record)`);
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16); // central directory offset
  const names = [];
  const CDH_SIG = 0x02014b50; // central directory file header
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(off) !== CDH_SIG) break;
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    names.push(buf.toString('utf8', off + 46, off + 46 + nameLen));
    off += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

/** Return the list of packaged file paths, from a built .vsix or from `vsce ls`. */
function listFiles() {
  if (vsixPath) {
    if (!existsSync(vsixPath)) {
      console.error(`✖ VSIX not found: ${vsixPath}`);
      process.exit(1);
    }
    return listZipEntries(vsixPath).map((l) => l.replace(/^extension\//, ''));
  }
  // On Windows npx is a .cmd file, which Node (since the CVE-2024-27980 fix)
  // refuses to spawn without a shell: `spawnSync npx.cmd EINVAL`. One constant
  // command line through the shell works on every platform.
  const out = execSync('npx @vscode/vsce ls', { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return out.split('\n');
}

const files = listFiles();
const has = (re) => files.some((f) => re.test(f));

// 'darwin' | 'linux' | 'win32', and 'x64' | 'arm64'. The CPU matters: matching
// only `sharp-linux-` passed a linux-arm64 VSIX that carried sharp-linux-x64 (#579).
const [platform, arch] = target ? targetToPlatformDir(target).split('/') : [process.platform, process.arch];
// sharp names Alpine's (musl) packages linuxmusl.
const sharpOs = target?.startsWith('alpine-') ? 'linuxmusl' : platform;
// Escaped: the target comes from the command line. targetToPlatformDir already
// restricts it, but a pattern is never built from unescaped input.
const escapeRe = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const sharpTag = `${escapeRe(sharpOs)}-${escapeRe(arch)}`;
const hostSharp = new RegExp(`@img[/\\\\]sharp-${sharpTag}[/\\\\]`);
// On linux and darwin, sharp's binary loads libvips from its own package; npm can
// skip that optional dependency and leave embeddings broken in the installed build.
// The win32 package carries its DLLs itself.
const hostLibvips = new RegExp(`@img[/\\\\]sharp-libvips-${sharpTag}[/\\\\]`);

const checks = [
  // The file the bundle's import() resolves, not just any file in the package:
  // a VSIX with only tree-sitter.cjs passed the old check and loaded no grammar.
  ['web-tree-sitter runtime', /web-tree-sitter[/\\]tree-sitter\.js\b/],
  ['tree-sitter grammars', /grammars[/\\]tree-sitter-typescript\.wasm/],
  ['@huggingface/transformers dist', /@huggingface[/\\]transformers[/\\]dist[/\\]/],
  // Without it, embedding falls back to the extension host's own thread, which
  // every extension in the window shares (#399).
  ['embedding worker', /(^|[/\\])dist[/\\]embeddingWorker\.js\b/],
  // pdf.js imports its in-process worker from beside the bundle; without it
  // every read_pdf in the installed extension fails (#668).
  ['pdf.js worker', /(^|[/\\])dist[/\\]pdf\.worker\.mjs\b/],
  [`host sharp native binary (${sharpOs}-${arch})`, hostSharp],
  ...(platform === 'win32' ? [] : [[`sharp libvips (${sharpOs}-${arch})`, hostLibvips]]),
  ['onnxruntime native binary', /onnxruntime-node[/\\]bin[/\\]napi-v6[/\\].+\.(node|dylib|so|dll)/],
  // screenshot_page require()s it at runtime. It was a devDependency and never
  // shipped, so the tool was dead in every installed SideCar -- unnoticed
  // because no check asked for it.
  ['playwright-core runtime', /playwright-core[/\\]lib[/\\]server[/\\]/],
];

const missing = checks.filter(([, re]) => !has(re)).map(([name]) => name);

if (missing.length > 0) {
  console.error('✖ VSIX smoke check FAILED — these runtime files are missing:');
  for (const name of missing) console.error(`    - ${name}`);
  console.error(
    '\nThe extension would install but its tree-sitter / embedding / vision features would break.\n' +
      'Likely cause: packaged with `--no-dependencies`, or a .vscodeignore that no longer re-includes these paths.',
  );
  process.exit(1);
}

// Deny-list: content that must NEVER ship in a public .vsix. `internal/` is
// the gitignored private-docs directory (strategy notes, dogfood plans) —
// v0.116.0 shipped it because nothing gated on it; this check makes that
// class of leak fail the release instead of passing the smoke check.
const forbidden = [
  // onnxruntime GPU execution providers. SideCar runs embeddings on CPU and never
  // registers one; the linux/x64 install downloads a 301 MB CUDA provider by
  // default, which made the v0.124.0 linux-x64 .vsix 3x every other target.
  // Prevented by ONNXRUNTIME_NODE_INSTALL=skip on the runner; asserted here.
  ['onnxruntime GPU provider', GPU_PROVIDER_RE],
  ['internal/ private docs', /^internal[/\\]/],
  ['.sidecar/ workspace state', /^\.sidecar[/\\]/],
  ['.env files', /^\.env($|\.)/],
  // A Python virtualenv created for tooling. `.graphify-venv` (built for the
  // code-graph differential) put 4,181 files and 139 MB into the 0.122.4
  // package: .gitignore covered it, .vscodeignore is a separate list and did
  // not. Matched by the packages directory as well as the name, so a venv
  // called anything at all is caught.
  ['python virtualenv', /(^|[/\\])(\.?[\w.-]*venv)[/\\]|[/\\](site|dist)-packages[/\\]/],
];
const leaked = forbidden
  .map(([name, re]) => [name, files.filter((f) => re.test(f))])
  .filter(([, hits]) => hits.length > 0);

if (leaked.length > 0) {
  console.error('✖ VSIX deny-list check FAILED — private content is packaged:');
  for (const [name, hits] of leaked) {
    console.error(
      `    - ${name}: ${hits.slice(0, 5).join(', ')}${hits.length > 5 ? ` (+${hits.length - 5} more)` : ''}`,
    );
  }
  console.error('\nAdd the path to .vscodeignore and repackage.');
  process.exit(1);
}

// Per-target platform check. Each .vsix is built for one target, but
// onnxruntime-node bundles every platform's binaries and vsce packages what
// is on disk; scripts/prune-onnxruntime-platforms.mjs removes the others on
// the runner and this asserts it happened.
if (target) {
  const problems = checkPackagePlatforms(files, target);
  if (problems.length > 0) {
    console.error(`✖ VSIX platform check FAILED for target ${target}:`);
    for (const p of problems) console.error(`    - ${p}`);
    console.error('\nRun scripts/prune-onnxruntime-platforms.mjs <target> before packaging.');
    process.exit(1);
  }
  console.log(`✓ onnxruntime binaries: only ${target}`);
}

// Size ceiling. The deny-list only catches what someone thought to name, and
// this check passed a 4,785-file package without comment because it only ever
// asked whether required things were PRESENT — never whether anything unwanted
// had joined them. A count this far above the norm means something bulk landed
// in the tree, whatever it is called.
// Raised 1200 -> 1700 for playwright-core (~410 files, deliberate: the
// visual-verify tools need it at runtime). A normal package is now ~1,470.
const FILE_CEILING = 1700;
if (files.length > FILE_CEILING) {
  console.error(
    `✖ VSIX size check FAILED — ${files.length} files, ceiling ${FILE_CEILING}.\n` +
      `  A normal package is ~1,470. Something bulk is being included that the deny-list\n` +
      `  above does not name. Inspect with: npx @vscode/vsce ls --tree\n` +
      `  Then exclude it in .vscodeignore — note that .gitignore does NOT apply here.`,
  );
  const top = {};
  for (const f of files) {
    const seg = f.split(/[/\\]/).slice(0, 2).join('/');
    top[seg] = (top[seg] ?? 0) + 1;
  }
  console.error('\n  Largest directories by file count:');
  for (const [dir, n] of Object.entries(top)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)) {
    console.error(`    ${String(n).padStart(5)}  ${dir}`);
  }
  process.exit(1);
}

console.log(
  `✓ VSIX smoke check passed — all runtime dependencies present (platform: ${platform}, files: ${files.length}/${FILE_CEILING}).`,
);
