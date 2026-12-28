#!/usr/bin/env node
// Copy pdf.js's worker file next to the extension bundle (#668).
//
// esbuild bundles pdf-parse into dist/extension.js. In Node, pdf.js runs its
// worker in-process ("fake worker") by importing ./pdf.worker.mjs relative to
// the bundle, so without this file beside dist/extension.js every read_pdf in
// the installed extension fails with "Setting up fake worker failed". The
// unbundled build (tests, out/) finds the worker inside node_modules instead.
//
// Usage: node scripts/copy-pdf-worker.mjs [outDir]   (default: dist)
import { copyFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = resolve(root, process.argv[2] ?? 'dist');
// The CJS build is what esbuild bundles (package.json "require" export), so its worker matches.
const pkgMain = createRequire(join(root, 'package.json')).resolve('pdf-parse');
const src = join(dirname(pkgMain), 'pdf.worker.mjs');
mkdirSync(outDir, { recursive: true });
copyFileSync(src, join(outDir, 'pdf.worker.mjs'));
console.log(`copied ${src} -> ${join(outDir, 'pdf.worker.mjs')}`);
