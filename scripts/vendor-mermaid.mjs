#!/usr/bin/env node
// Copy mermaid's browser bundle into media/, where the chat webview loads it.
//
// The webview cannot import from node_modules (it is excluded from the VSIX),
// so media/mermaid.min.js is a committed copy. It went unrefreshed while the
// `mermaid` devDependency moved on, which is how the shipped extension kept a
// KaTeX that Dependabot only reported against the unused npm copy. Re-run this
// after any change to the `mermaid` version; mermaidVendor.test.ts fails until
// the two match.
import { copyFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
copyFileSync(join(root, 'node_modules/mermaid/dist/mermaid.min.js'), join(root, 'media/mermaid.min.js'));
