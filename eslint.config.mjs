import path from 'node:path';
import { fileURLToPath } from 'node:url';
import tsParser from '@typescript-eslint/parser';
import tsPlugin from '@typescript-eslint/eslint-plugin';

export default [
  // Byte-domain test corpus: data files whose exact bytes are the fixture.
  // Vendored bundles (media/mermaid.min.js): not ours to lint, and the 5.7 MB
  // minified mermaid exhausts eslint's heap.
  { ignores: ['**/__corpus__/**', 'media/*.min.js'] },
  {
    files: ['src/**/*.ts', 'tests/**/*.ts', 'bench/**/*.ts'],
    languageOptions: {
      parser: tsParser,
      parserOptions: {
        ecmaVersion: 2022,
        sourceType: 'module',
      },
    },
    plugins: {
      '@typescript-eslint': tsPlugin,
    },
    rules: {
      // Errors
      'no-eval': 'error',
      'no-implied-eval': 'error',
      'no-new-func': 'error',
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],

      // Code quality
      eqeqeq: ['error', 'always'],
      'no-var': 'error',
      'prefer-const': 'warn',
      'no-throw-literal': 'error',

      // Off — handled by Prettier
      indent: 'off',
      semi: 'off',
      quotes: 'off',
    },
  },
  {
    // Evals and benches were linted by nothing at all — `eslint.config.mjs`
    // matched only `src/**` and `media/**`, and `lint-staged` only `src/**` and
    // `bench/**`, so a change confined to `tests/**` passed the pre-commit hook
    // without tsc, eslint or vitest running. Two rules genuinely do not carry
    // over from src:
    files: ['tests/**/*.ts', 'bench/**/*.ts'],
    rules: {
      // In the extension, console output is a bug — it belongs in the logger.
      // In an eval, the printed result IS the product; several files already
      // carried a per-line disable saying exactly that.
      'no-console': 'off',
      // `x == null` is the deliberate "null or undefined" idiom, used with a
      // comment saying so in the BFCL AST checker. Everything else stays
      // strict, and src is untouched.
      eqeqeq: ['error', 'always', { null: 'ignore' }],
    },
  },
  {
    // Webview scripts run in the VS Code webview (browser) context, not Node,
    // and are plain JS — so they are NOT covered by tsc or the src/ TS lint
    // block above. Without this block undefined-identifier bugs (a typo'd
    // variable, a wrong DOM container name) ship silently: that is exactly how
    // three dead `suggestNextSteps` bugs survived every review. `no-undef`
    // here is the mechanical backstop for that whole class.
    files: ['media/**/*.js'],
    ignores: ['media/*.min.js'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'script',
      globals: {
        // Webview ↔ extension bridge
        acquireVsCodeApi: 'readonly',
        // Browser/DOM globals used by the webview scripts
        window: 'readonly',
        document: 'readonly',
        navigator: 'readonly',
        location: 'readonly',
        console: 'readonly',
        setTimeout: 'readonly',
        clearTimeout: 'readonly',
        setInterval: 'readonly',
        clearInterval: 'readonly',
        requestAnimationFrame: 'readonly',
        cancelAnimationFrame: 'readonly',
        fetch: 'readonly',
        FormData: 'readonly',
        Blob: 'readonly',
        File: 'readonly',
        FileReader: 'readonly',
        URL: 'readonly',
        Image: 'readonly',
        Audio: 'readonly',
        Event: 'readonly',
        CustomEvent: 'readonly',
        KeyboardEvent: 'readonly',
        MouseEvent: 'readonly',
        MutationObserver: 'readonly',
        ResizeObserver: 'readonly',
        IntersectionObserver: 'readonly',
        DOMParser: 'readonly',
        Node: 'readonly',
        HTMLElement: 'readonly',
        getComputedStyle: 'readonly',
        XMLSerializer: 'readonly',
        AudioContext: 'readonly',
        CSS: 'readonly',
        NodeFilter: 'readonly',
        structuredClone: 'readonly',
        atob: 'readonly',
        btoa: 'readonly',
        crypto: 'readonly',
        performance: 'readonly',
        alert: 'readonly',
        confirm: 'readonly',
        prompt: 'readonly',
        MediaRecorder: 'readonly',
        SpeechRecognition: 'readonly',
        webkitSpeechRecognition: 'readonly',
      },
    },
    rules: {
      'no-undef': 'error',
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      'no-var': 'error',
      // 'smart' permits the `x != null` idiom (catches null AND undefined),
      // which the webview relies on, while still flagging other loose equality.
      eqeqeq: ['error', 'smart'],
      indent: 'off',
      semi: 'off',
      quotes: 'off',
    },
  },
  {
    // Release and build scripts (bump, verify-release, copy-grammars) were in no
    // lint target (#366). They are plain Node ESM, outside every tsconfig, so
    // `no-undef` is the backstop here as it is for the webview.
    files: ['scripts/**/*.mjs'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: {
        process: 'readonly',
        console: 'readonly',
        Buffer: 'readonly',
        URL: 'readonly',
        setTimeout: 'readonly',
        clearTimeout: 'readonly',
        setInterval: 'readonly',
        clearInterval: 'readonly',
        structuredClone: 'readonly',
        fetch: 'readonly',
        AbortController: 'readonly',
      },
    },
    rules: {
      'no-undef': 'error',
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      'no-var': 'error',
      'prefer-const': 'warn',
      eqeqeq: ['error', 'always', { null: 'ignore' }],
    },
  },
  {
    // Production code routes diagnostics through the central `logger`
    // (src/system/logger.ts → "SideCar" output channel), never the dev
    // console. Tests and the eval/integration harness under src/test/ may use
    // console freely (they run outside the extension host).
    files: ['src/**/*.ts'],
    ignores: ['**/*.test.ts', 'src/test/**/*.ts'],
    rules: {
      'no-console': 'error',
    },
  },
  {
    // Type-aware rules: the bug class that recurred most in the October 2026
    // review -- promises nobody awaited or caught (a disk write or audit-log
    // failure became an unhandled rejection and vanished; a try/catch around an
    // un-awaited call caught nothing) -- plus switches that silently ignore a
    // union member added later. They need type information, so they read the
    // three tsconfig projects. src/test/integration (built separately) and the
    // frozen tests/llm-eval/fixtures are in none of them, so they keep the rules
    // above without these.
    files: ['src/**/*.ts', 'tests/**/*.ts', 'bench/**/*.ts'],
    ignores: ['src/test/integration/**', 'tests/llm-eval/fixtures/**'],
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.json', './tsconfig.tests.json', './tsconfig.bench.json'],
        tsconfigRootDir: path.dirname(fileURLToPath(import.meta.url)),
      },
    },
    rules: {
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-misused-promises': 'error',
      '@typescript-eslint/await-thenable': 'error',
      // A `default:` branch counts as handling the rest; the rule is for
      // switches with none, where a new member falls through unnoticed.
      '@typescript-eslint/switch-exhaustiveness-check': ['error', { considerDefaultExhaustiveForUnions: true }],
    },
  },
  {
    // `mock.mockImplementation(async ...)` on a loosely typed vi.fn() reads as
    // "promise where void was expected" -- 27 such findings, none a bug. The
    // conditional and spread checks still apply.
    files: ['**/*.test.ts'],
    ignores: ['src/test/integration/**', 'tests/llm-eval/fixtures/**'],
    rules: {
      '@typescript-eslint/no-misused-promises': ['error', { checksVoidReturn: false }],
    },
  },
];
