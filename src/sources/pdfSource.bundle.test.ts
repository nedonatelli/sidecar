import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { build } from 'esbuild';

// #668: the source-tree tests can pass while the packaged extension fails,
// because esbuild bundles pdf-parse into dist/extension.js and the .vsix ships
// no node_modules. Two things broke there and nowhere else: pdf.js needed the
// native @napi-rs/canvas for DOMMatrix, and its in-process worker is imported
// from ./pdf.worker.mjs beside the bundle.
//
// This bundles pdfSource.ts with the extension's esbuild settings into a temp
// directory with no node_modules, adds the worker the way `npm run bundle` does
// (scripts/copy-pdf-worker.mjs), and parses the fixture in a separate Node.

const REPO = path.join(__dirname, '..', '..');
const FIXTURE = path.join(__dirname, '__fixtures__', 'two-pages.pdf');
let dir = '';

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sidecar-pdf-bundle-'));
  const entry = path.join(dir, 'entry.ts');
  fs.writeFileSync(
    entry,
    [
      `import * as fs from 'node:fs';`,
      `import { parsePdf } from ${JSON.stringify(path.join(__dirname, 'pdfSource.ts').replace(/\\/g, '/'))};`,
      `parsePdf(fs.readFileSync(process.argv[2])).then(`,
      `  (r) => console.log(JSON.stringify({ numpages: r.numpages, title: r.info.Title, text: r.text })),`,
      `  (e) => { console.error(String(e)); process.exit(1); },`,
      `);`,
    ].join('\n'),
  );
  await build({
    entryPoints: [entry],
    bundle: true,
    outfile: path.join(dir, 'extension.js'),
    format: 'cjs',
    platform: 'node',
    minify: true,
    treeShaking: true,
    logLevel: 'silent',
  });
  execFileSync(process.execPath, [path.join(REPO, 'scripts', 'copy-pdf-worker.mjs'), dir]);
}, 60_000);

afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('pdf-parse inside the extension bundle (#668)', () => {
  it('parses a real PDF with no node_modules beside the bundle', () => {
    expect(fs.existsSync(path.join(dir, 'node_modules'))).toBe(false);
    const out = execFileSync(process.execPath, [path.join(dir, 'extension.js'), FIXTURE], {
      cwd: dir,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const result = JSON.parse(out.trim().split('\n').pop()!);
    expect(result.numpages).toBe(2);
    expect(result.title).toBe('SideCar fixture');
    expect(result.text).toContain('SideCar PDF fixture page one');
    expect(result.text).toContain('Second page says disulfide');
  }, 60_000);
});
