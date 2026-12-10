import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { resolve } from 'path';

// media/mermaid.min.js is a committed copy of mermaid's browser bundle; the
// `mermaid` devDependency only pins which release it is. The copy sat at
// 11.14.0 while that pin moved, so the shipped extension kept a KaTeX that was
// fixed upstream. `npm run vendor:mermaid` refreshes the copy.

const read = (p: string): string => readFileSync(resolve(process.cwd(), p), 'utf8');

describe('vendored mermaid bundle', () => {
  it('matches the installed mermaid release', () => {
    const installed = JSON.parse(read('node_modules/mermaid/package.json')).version as string;
    // The bundle's own version record, e.g. `{version:"12.4.1"}`.
    expect(read('media/mermaid.min.js'), 'run `npm run vendor:mermaid`').toContain(`{version:"${installed}"}`);
  });
});
