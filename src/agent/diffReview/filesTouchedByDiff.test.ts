import { describe, it, expect } from 'vitest';
import { filesTouchedByDiff } from './shared.js';

// #580: the header pattern took \S+ names, so a path with a space or git's
// quoting was dropped from Fork/Facets file lists and overlap warnings.
describe('filesTouchedByDiff with paths git spells out', () => {
  it('keeps a path with spaces', () => {
    const diff = [
      'diff --git a/docs/my notes.md b/docs/my notes.md',
      '--- a/docs/my notes.md',
      '+++ b/docs/my notes.md',
      '@@ -1 +1 @@',
    ].join('\n');
    expect(filesTouchedByDiff(diff)).toEqual(['docs/my notes.md']);
  });

  it('decodes a quoted path: octal UTF-8 bytes and escaped quotes', () => {
    const quoted = String.raw`"a/caf\303\251 \"x\".ts"`;
    const quotedB = String.raw`"b/caf\303\251 \"x\".ts"`;
    const diff = [`diff --git ${quoted} ${quotedB}`, `--- ${quoted}`, `+++ ${quotedB}`].join('\n');
    expect(filesTouchedByDiff(diff)).toEqual(['café "x".ts']);
  });

  it('reads both names of a rename with spaces from the rename lines', () => {
    const diff = [
      'diff --git a/old name.ts b/new name.ts',
      'similarity index 100%',
      'rename from old name.ts',
      'rename to new name.ts',
    ].join('\n');
    expect(filesTouchedByDiff(diff).sort()).toEqual(['new name.ts', 'old name.ts']);
  });

  it('keeps a deleted file and an added file in a git diff', () => {
    const diff = [
      'diff --git a/gone.ts b/gone.ts',
      'deleted file mode 100644',
      '--- a/gone.ts',
      '+++ /dev/null',
      'diff --git a/new file.ts b/new file.ts',
      'new file mode 100644',
      '--- /dev/null',
      '+++ b/new file.ts',
    ].join('\n');
    expect(filesTouchedByDiff(diff).sort()).toEqual(['gone.ts', 'new file.ts']);
  });

  it('drops the timestamp a non-git +++ line carries after a tab', () => {
    const diff = ['--- old/a b.txt\t2026-01-01', '+++ new/a b.txt\t2026-01-02'].join('\n');
    expect(filesTouchedByDiff(diff)).toEqual(['new/a b.txt']);
  });
});
