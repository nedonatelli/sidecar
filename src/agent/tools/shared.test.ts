import { describe, it, expect, vi } from 'vitest';
import * as path from 'path';
import { workspace } from 'vscode';
import { grepArgs, caseInsensitiveGlob } from './grepArgs.js';
import {
  resolveWorkspaceReadPath,
  resolveRoot,
  resolveRootUri,
  getRoot,
  getRootUri,
  validateFilePath,
  MAX_FILE_PATH_CHARS,
  isSensitiveFile,
  isProtectedWritePath,
  shellQuote,
  hasShellMetachar,
  formatToolError,
} from './shared.js';

describe('resolveRoot / resolveRootUri', () => {
  // The tests exercise the override logic — when a `context.cwd` is
  // present, the helper must prefer it over the workspace folder;
  // without it, both helpers should delegate to the existing
  // getRoot / getRootUri functions. This is the hinge that lets
  // ShadowWorkspace pin every fs.ts tool call into the shadow
  // worktree without changing any tool's internal logic.

  describe('resolveRoot', () => {
    it('returns context.cwd when set', () => {
      expect(resolveRoot({ cwd: '/tmp/shadow-xyz' })).toBe('/tmp/shadow-xyz');
    });

    it('falls back to getRoot() when context is undefined', () => {
      // The vscode mock returns '/mock-workspace' for workspaceFolders[0].
      expect(resolveRoot(undefined)).toBe(getRoot());
    });

    it('falls back to getRoot() when context.cwd is undefined', () => {
      expect(resolveRoot({})).toBe(getRoot());
    });

    it('returns context.cwd even when it is an empty string — treats empty string as explicit', () => {
      // Nullish coalescing (??) on cwd means empty string is kept, not
      // overridden. Documenting the behavior — if someone sets
      // context.cwd to '', they get '' back, not getRoot(). Caller
      // should not pass empty string if they want the workspace
      // fallback; pass undefined instead.
      expect(resolveRoot({ cwd: '' })).toBe('');
    });
  });

  describe('resolveRootUri', () => {
    it('returns a URI built from context.cwd when set', () => {
      const uri = resolveRootUri({ cwd: '/tmp/shadow-xyz' });
      expect(uri.fsPath).toBe('/tmp/shadow-xyz');
    });

    it('falls back to getRootUri() when context is undefined', () => {
      const resolved = resolveRootUri(undefined);
      const direct = getRootUri();
      expect(resolved.fsPath).toBe(direct.fsPath);
    });

    it('throws the workspace-not-open error when no cwd and no workspace folder', () => {
      // Simulate the "fresh VS Code window, no folder open" state.
      // getRootUri throws in this case — resolveRootUri should too
      // when there's nothing to fall back to.
      vi.spyOn(workspace, 'workspaceFolders', 'get').mockReturnValue(undefined as never);
      expect(() => resolveRootUri(undefined)).toThrow(/No workspace folder open/);
      vi.restoreAllMocks();
    });

    it('does NOT throw when no workspace folder but context.cwd is set', () => {
      vi.spyOn(workspace, 'workspaceFolders', 'get').mockReturnValue(undefined as never);
      expect(() => resolveRootUri({ cwd: '/tmp/shadow-xyz' })).not.toThrow();
      vi.restoreAllMocks();
    });
  });
});

// ---------------------------------------------------------------------------
// validateFilePath
// ---------------------------------------------------------------------------
describe('validateFilePath', () => {
  it('returns null for a valid relative path', () => {
    expect(validateFilePath('src/app.ts')).toBeNull();
  });

  it('rejects empty path', () => {
    expect(validateFilePath('')).toContain('empty');
  });

  it('rejects path with backtick', () => {
    expect(validateFilePath('src/`evil`.ts')).toContain('invalid characters');
  });

  it('rejects a path longer than MAX_FILE_PATH_CHARS even when every segment is short', () => {
    const long = Array.from({ length: Math.ceil((MAX_FILE_PATH_CHARS + 1) / 10) }, () => 'abcdefghi').join('/');
    expect(long.length).toBeGreaterThan(MAX_FILE_PATH_CHARS);
    expect(validateFilePath(long)).toContain('file path too long');
  });

  it('accepts a real 103-char repository path (#509: the old 80-char cap refused it)', () => {
    const sphinxFixture =
      'tests/roots/test-ext-autosummary-imported_members/autosummary_dummy_package/autosummary_dummy_module.py';
    expect(sphinxFixture.length).toBe(103);
    expect(validateFilePath(sphinxFixture)).toBeNull();
  });

  it('rejects path segment longer than 60 chars', () => {
    const longSeg = 'src/' + 'a'.repeat(61) + '.ts';
    expect(validateFilePath(longSeg)).toContain('segment too long');
  });

  it('rejects path traversal', () => {
    expect(validateFilePath('src/../etc/passwd')).toContain('path traversal');
  });

  // #562: a `..` inside a segment is not a parent reference. Catch-all route
  // files were refused by every file tool.
  it.each(['app/blog/[...slug]/page.tsx', 'pages/[...all].tsx', 'src/[[...opt]]/+page.svelte', 'notes/v1..v2.md'])(
    'accepts %s',
    (p) => {
      expect(validateFilePath(p)).toBeNull();
    },
  );

  // Windows strips trailing dots and spaces from a segment, so these climb too.
  it.each(['..', '../x', 'a/..', 'a\\..\\b', '.. /x', '.../x', 'a/.. ./b'])('refuses %s as traversal', (p) => {
    expect(validateFilePath(p)).toContain('path traversal');
  });

  it('rejects absolute paths', () => {
    expect(validateFilePath('/etc/passwd')).toContain('absolute');
  });
});

// ---------------------------------------------------------------------------
// isSensitiveFile
// ---------------------------------------------------------------------------
describe('isSensitiveFile', () => {
  // A repository's git config can carry a token in a remote URL or a CI
  // extraheader; it is known by its place, not its name.
  it('detects a repository git config, including submodules and absolute or Windows paths', () => {
    for (const p of [
      '.git/config',
      './.git/config',
      'C:\\work\\repo\\.git\\config',
      '/home/u/repo/.git/config',
      '.git/modules/vendor/lib/config',
      '.GIT/CONFIG',
    ]) {
      expect(isSensitiveFile(p), p).toBe(true);
    }
  });

  it('leaves other files named config alone', () => {
    for (const p of ['config', 'src/config', '.git/HEAD', 'docs/.git-config', 'config/.git/configs']) {
      expect(isSensitiveFile(p), p).toBe(false);
    }
  });

  it('detects .env file', () => {
    expect(isSensitiveFile('.env')).toBe(true);
    expect(isSensitiveFile('.env.local')).toBe(true);
  });

  it('detects .pem, .key, .p12 files', () => {
    expect(isSensitiveFile('server.pem')).toBe(true);
    expect(isSensitiveFile('private.key')).toBe(true);
    expect(isSensitiveFile('cert.p12')).toBe(true);
  });

  it('detects credentials.json', () => {
    expect(isSensitiveFile('credentials.json')).toBe(true);
  });

  it('returns false for normal files', () => {
    expect(isSensitiveFile('app.ts')).toBe(false);
    expect(isSensitiveFile('README.md')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// isProtectedWritePath
// ---------------------------------------------------------------------------
describe('isProtectedWritePath', () => {
  it('blocks .sidecar/settings.json', () => {
    expect(isProtectedWritePath('.sidecar/settings.json')).toContain('settings file');
  });

  it('blocks .sidecar/logs/ paths', () => {
    expect(isProtectedWritePath('.sidecar/logs/api.jsonl')).toContain('audit log');
  });

  it('blocks .sidecar/memory/ paths', () => {
    expect(isProtectedWritePath('.sidecar/memory/facts.md')).toContain('internal state');
  });

  it('allows normal project files', () => {
    expect(isProtectedWritePath('src/app.ts')).toBeNull();
    expect(isProtectedWritePath('.sidecar/SIDECAR.md')).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// shellQuote / hasShellMetachar / formatToolError
// ---------------------------------------------------------------------------
describe('shellQuote', () => {
  // #117: double quotes, which bash, cmd.exe and PowerShell all honour; cmd
  // reads single quotes as part of the file name.
  it('wraps a plain value in double quotes', () => {
    expect(shellQuote('hello')).toBe('"hello"');
    expect(shellQuote('my docs/main file.tex')).toBe('"my docs/main file.tex"');
    expect(shellQuote("it's")).toBe('"it\'s"');
  });

  it('keeps POSIX single quotes for characters a shell expands inside double quotes', () => {
    expect(shellQuote('$HOME')).toBe("'$HOME'");
    expect(shellQuote("it's $x")).toBe("'it'\\''s $x'");
    expect(shellQuote('%PATH%')).toBe("'%PATH%'");
  });
});

describe('hasShellMetachar', () => {
  it('returns true for semicolon', () => {
    expect(hasShellMetachar('cmd; rm -rf /')).toBe(true);
  });

  it('returns true for pipe', () => {
    expect(hasShellMetachar('cmd | cat')).toBe(true);
  });

  it('returns false for normal path', () => {
    expect(hasShellMetachar('src/app.ts')).toBe(false);
  });
});

describe('formatToolError', () => {
  it('extracts message from Error', () => {
    expect(formatToolError(new Error('oops'))).toBe('oops');
  });

  it('stringifies non-Error values', () => {
    expect(formatToolError('raw string')).toBe('raw string');
    expect(formatToolError(42)).toBe('42');
  });
});

// Read-only tools that need no approval must not become a way around
// read_file's rules: workspace files only, never credential files.
describe('resolveWorkspaceReadPath', () => {
  const root = path.resolve('/ws');
  it('resolves a workspace file', () => {
    expect(resolveWorkspaceReadPath('docs/spec.pdf', root)).toBe(path.join(root, 'docs', 'spec.pdf'));
  });
  it.each(['../outside.pdf', path.resolve('/home/u/.aws/credentials'), '/etc/passwd'])(
    'refuses %s outside the workspace',
    (p) => {
      expect(() => resolveWorkspaceReadPath(p, root)).toThrow(/outside the workspace/);
    },
  );
  it.each(['.env', 'config/.env.production', 'keys/server.pem', 'gcp/service-account.json'])(
    'refuses the credential file %s',
    (p) => {
      expect(() => resolveWorkspaceReadPath(p, root)).toThrow(/secrets or credentials/);
    },
  );
});

describe('grepArgs: credential files are never searched', () => {
  it('excludes them, after --include so the exclusion wins', () => {
    const args = grepArgs('KEY', '.');
    const include = args.indexOf('--include=*');
    for (const g of ['.env', '.env.*', '*.pem', 'id_rsa*', '*credentials.json']) {
      const at = args.indexOf(`--exclude=${caseInsensitiveGlob(g)}`);
      expect(at, g).toBeGreaterThan(include);
    }
    expect(args.slice(-3)).toEqual(['KEY', '--', '.']);
  });
});

// grep's --exclude is case-sensitive; read_file's credential rule is not.
describe('grep excludes credential files whatever their case', () => {
  it('turns each glob into a two-case bracket pattern', () => {
    expect(caseInsensitiveGlob('*.pem')).toBe('*.[pP][eE][mM]');
    expect(caseInsensitiveGlob('.env')).toBe('.[eE][nN][vV]');
  });
});
