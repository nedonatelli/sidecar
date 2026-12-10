# Contributing to SideCar

## Development setup

```bash
git clone https://github.com/nedonatelli/sidecar.git
cd sidecar
npm install
npm run compile   # TypeScript compilation
npm run test      # Run all tests
```

## The coding loop

1. **Branch off `main`.** Never commit directly to `main`. Commit meaning comes from the
   conventional-commit prefix, not the branch name.
2. **Complete implementations only.** No stubs, `TODO`, or placeholder code. Don't add error
   handling / fallbacks / validation for scenarios that can't happen.
3. **Match the surrounding code** — comment density, naming, idiom. Comment only when the
   _why_ is non-obvious; never narrate _what_ the code does.
4. **Co-locate tests** (`foo.ts` → `foo.test.ts`). New files should hit ≥80% coverage, and no
   change may drop a CI coverage metric below the floor (**70 / 63 / 67 / 71** —
   stmts / branches / funcs / lines, enforced in `vitest.config.ts`).
5. **Run `npm run check` before every commit** (see [Verification](#verification--the-test-pyramid)).
   Pre-commit hooks run a narrower subset automatically — don't rely on them alone. In a new
   `git worktree`, run `npx husky` there once, or the hooks don't run at all.
6. **Conventional commits** (`fix(agent): …`, `refactor(config): …`, `test(eval): …`) with a
   `Co-Authored-By` footer on AI-assisted commits.
7. **Never push or tag without an explicit request.** Committing when asked is fine; pushing
   and tagging are outward-facing and need a specific go-ahead.

**Refactors preserve the public surface.** When decomposing a large file, keep every caller
working by re-exporting from the original module (barrel pattern: `export * from './foo/x.js'`
or re-exported types). A green **full** suite after the split is the proof that "no behavior
change" holds.

**The smallest complete change.** Before writing anything, read the code the change touches
and list everything it has to reach: callers, tests, fixtures, config, exports, docs. Then
take the first option that fully works:

1. **It doesn't need to exist.** Leave out options and flexibility nobody asked for, and say
   in one line what you left out.
2. **It already exists here:** a helper, module or pattern in this repo. Use it the way its
   other callers do.
3. **Node's standard library or the VS Code API does it.**
4. **A dependency we already ship does it.** Never add a dependency for a few lines of code.
5. **Otherwise, the least new code that works.** A one-liner a reader has to decode is not
   small.

Small applies to the design, not the finish. Every caller, test and fixture the change
breaks is part of the change. A shorter diff never wins by dropping validation at a
boundary, error handling that protects user data, or a security check. For a bug, find
every caller of the function before editing it, and fix the cause once, in the shared code.

**Known limits get a `shortcut:` comment.** When code is complete for what's needed today
but has a limit you know about, mark it: `// shortcut: <the limit>, <when to revisit>`. This
is not the stub or `TODO` that rule 2 forbids: the code works, and the comment records where
it stops. `git grep -n "shortcut:"` lists them all.

## Project structure

```
src/
  agent/          # Agent loop, tool executor, sub-agents, memory, skills
  config/         # Settings, workspace index, constants, trust, reachability
  ollama/         # LLM backends (Ollama, Anthropic, OpenAI, Bedrock, Copilot, Gemini, Groq, Fireworks, OpenRouter)
  webview/        # Chat UI handlers, state management, webview HTML
  terminal/       # Shell session management
  github/         # GitHub API and auth
  edits/          # Diff preview, inline edit providers
media/
  chat.js         # Webview frontend (vanilla JS)
  chat.css        # Webview styles
  mermaid.min.js  # Mermaid diagram renderer
skills/           # Built-in skill definitions (markdown)
docs/             # Documentation site (GitHub Pages)
scripts/          # Automation scripts
```

## Key internal modules

| Module                           | Purpose                                                                                                                                                                                                                                                               |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `config/constants.ts`            | Centralized magic numbers (token estimation, context budgets, limits)                                                                                                                                                                                                 |
| `config/workspaceTrust.ts`       | Per-session trust decisions for workspace-level configs                                                                                                                                                                                                               |
| `config/providerReachability.ts` | Health check for all LLM provider types                                                                                                                                                                                                                               |
| `agent/tools/`                   | Tool registry, definitions, and executors — `tools.ts` is a thin composer over per-subsystem files (`fs`, `search`, `shell`, `git`, `diagnostics`, `knowledge`, `settings`)                                                                                           |
| `agent/executor.ts`              | Tool approval flow, permission checks, special tool routing                                                                                                                                                                                                           |
| `agent/loop.ts` + `agent/loop/`  | Main agent iteration loop. `loop.ts` is the orchestrator (~900 lines, one iteration reads top-to-bottom); every responsibility (state, compression, streaming, cycle detection, tool execution, policies, finalization) lives in a focused helper under `agent/loop/` |

## Verification — the test pyramid

SideCar _is_ an agent loop wired to fragile model runtimes, so "it compiles and unit tests
pass" is necessary but not sufficient. Match the tier to the risk of the change; run all
tiers before a release.

| Tier  | When                              | What                                                                                                                         | Gate                                   |
| ----- | --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| **0** | every commit                      | `npm run check`                                                                                                              | all green                              |
| **1** | pre-release · no model            | `npm run build` · `npm run package` · `npm run verify:package` · `npm run test:coverage` · Stryker (`npm run test:mutation`) | `.vsix` verifies; mutation score holds |
| **2** | pre-release · needs a local model | `eval:smoke` on `qwen2.5-coder:7b` + a differential 2nd model                                                                | **zero infra errors**                  |
| **3** | periodic campaign                 | `bench:bfcl`, `bench:swe:predict`                                                                                            | tracked over time                      |

```bash
npm test              # Run all tests
npm run test:watch    # Watch mode
npm run test:coverage # Coverage (must stay above the CI floor 70/63/67/71)
npm run check         # Tier 0 gate, the same steps as CI: type checks, lint, deadcode (both passes), format, bundle, grammars, test
```

### Tier 1 — mutation testing ("verify-the-verifier")

Stryker (`stryker.conf.json`) mutates the moat-critical modules — the completion gate and its
`completionGate/` submodules, `keepBestRatchet`, `analyticBounds`, `injectionGuard`,
`jsonRepair` — to prove their tests _catch faults_, not just pass. It's on-demand (too slow
for CI): `npm run test:mutation`. If you change one of these modules, re-run it and don't let the
score regress. **Baseline: 71.47%** (4,531 of 6,340 mutants detected; `main` `390ed4c`,
2026-10-17; about an hour on 4 workers). Compare a run's "Final mutation score" against it;
the report lands in `reports/mutation/mutation.json` (gitignored). **If you move moat code**
(e.g. a decomposition), add the new file paths to the `mutate` list — otherwise the hardening
silently stops covering it.

### Tier 2 — "zero infra errors" is the real gate

A model scoring 4/9 on evals is fine; a model _crashing the agent loop_ is a release blocker.
When running evals, distinguish model misses (acceptable) from infrastructure failures
(blocking):

- HTTP 500s / malformed-output crashes
- `Unknown tool` (tool-call parsing or dispatch bug)
- an empty final answer (the answer was trapped in the thinking channel)
- thrash to `maxIterations` with no progress

Run on **at least two models** — a differential is how you tell a SideCar bug (fails on every
model) from a model quirk (fails on one). Targeting:

```bash
SIDECAR_EVAL_BACKEND=ollama SIDECAR_EVAL_MODEL=qwen2.5-coder:7b npm run eval:smoke
SIDECAR_EVAL_CASE=<case-id> ...   # run a single case fast
```

## Version bumping

Use the automated bump script to update the version across all files:

```bash
npm run bump 0.40.0 "brief summary of what changed"
```

This is `scripts/bump-version.mjs` — one Node implementation for every platform
(`scripts/bump-version.sh` and `scripts/bump-version.bat` only forward to it). It:

1. Validates the version is a legal next step from the latest `vX.Y.Z` tag
2. Runs the test suite and captures pass counts (`--skip-tests` to leave them for `verify:release`)
3. Counts tools and skills from source code — the same derivation `verify:release` re-checks
4. Updates `package.json` + `package-lock.json`, `CHANGELOG.md` (an `[Unreleased]` body becomes the new
   version's body), `README.md`, `SECURITY.md`, `docs/index.html` (landing page stats and hero
   version), `docs/agent-mode.md`, `docs/troubleshooting.md`
5. Prints the changed files for review before committing — `--dry-run` prints without writing

After running the script, review the CHANGELOG entry and expand it with proper sections (Added, Fixed, etc.) before committing.

## Release checklist

A release has two halves: **verification** (does it work?) and **content sync** (do the docs
reflect it?). Do the verification first — run [the test pyramid](#verification--the-test-pyramid)
Tiers 0–2 (all green, zero infra errors) and Tier 1 packaging (`.vsix` builds and
`verify:package` passes). Only then do the doc sync below.

Then install the packaged build and start it the way a user does: **`npm run test:vsix -- --vsix <file>.vsix`**
(or `-- --build` to package first). It installs the `.vsix` into a clean VS Code with its own
extensions and user-data directories, opens a fresh `git archive` copy of this repo, and records an
extension-host CPU profile from the first line of activation. It fails a run that misses a startup
budget: indexing reaches `ready`, tree-sitter → symbol graph, the documentation index, the longest
event-loop stall, and no module-load failures. It runs three times, because startup stalls are
intermittent. The integration suite cannot catch these: it loads SideCar from the source tree,
with the full `node_modules`, not the pruned package (#396). Attach `report.md` from
`.vsix-smoke/<run>/` to the release eval. A failing run's `.cpuprofile` names the function that
held the thread.

After the doc sync, and immediately before tagging, run **`npm run verify:release`**.
The bump script records test/tool/skill counts at the moment it runs; anything
committed afterwards silently invalidates them. In 0.122.2 the recorded count was
8501 while the shipped build had 8502 — in both `CHANGELOG.md` and
`docs/index.html` — and the fix that changed it had no changelog entry at all.
`verify:release` re-derives every number and fails if the release claims something
that is no longer true. It is not a CI gate on purpose: test counts change on
nearly every commit, so gating per-commit would fire constantly and be tuned out.

Every version bump is a content change, not just a number change. The bump script handles the mechanical updates (version strings, stat counts, landing-page stats); feature-level documentation sync is manual and must be done **before** tagging. Run through this list in order:

### Content sync (manual — required)

For every feature, config key, command, slash command, or user-visible behavior change shipped in the release, verify each doc is accurate. If the release added a feature to a subsystem the doc covers, update the doc:

| Surface                            | When to update                                                                                                                                                                                                                                                                                                                                                      |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `README.md` "Features" section     | Any user-visible capability added or meaningfully changed. Add a dated `*(new in vX.Y)*` bullet rather than silently editing an existing one.                                                                                                                                                                                                                       |
| `docs/overview.md`                 | Any headline feature. The overview is the first thing a new user reads — headline features missing from it are invisible.                                                                                                                                                                                                                                           |
| `docs/index.html` (landing)        | Stats (test/tool counts) and the hero version string are bumped mechanically by the script. **Manually** review the hero copy and the **capability comparison table** on any headline feature or competitive-positioning change — the script does not touch prose or the table.                                                                                     |
| `docs/slash-commands.md`           | Any new `/command` or `SideCar: <Command>` palette entry.                                                                                                                                                                                                                                                                                                           |
| `docs/agent-mode.md`               | Any new agent mode, approval tier, dispatch mechanism, or tool surface.                                                                                                                                                                                                                                                                                             |
| `docs/configuration.md`            | Any new `sidecar.*` setting. New config keys without a docs entry are unsupported; list them with defaults, clamp ranges, and a one-line description of what they control.                                                                                                                                                                                          |
| `docs/extending-sidecar.md`        | Any new extension surface (a new way for third parties to add skills, facets, tools, MCP servers, hooks, or SDK contributions).                                                                                                                                                                                                                                     |
| `docs/hooks-and-tasks.md`          | Any change to `sidecar.hooks`, `sidecar.eventHooks`, or `sidecar.scheduledTasks` semantics.                                                                                                                                                                                                                                                                         |
| `docs/rag-and-memory.md`           | Any retrieval, memory, or context-injection change.                                                                                                                                                                                                                                                                                                                 |
| `docs/security-scanning.md`        | Any secrets-pattern catalog update, new vulnerability detector, or trust-model change.                                                                                                                                                                                                                                                                              |
| `SECURITY.md`                      | Supported-version table is bumped mechanically by the script. **Manually** verify: the `SECRET_PATTERNS_VERSION` "unchanged through vX.Y.Z" line (advance the version only if the catalog truly didn't change; bump the number + add a change-history row if it did), the threat-model sections (any new tool / shell / MCP / write surface), and dependency names. |
| `docs/model-compatibility.md`      | Any eval sweep that changes a model's rating, adds/removes a recommended model, or changes hardware guidance. Bump the "Last verified: vX.Y" line every release the table was re-checked.                                                                                                                                                                           |
| `docs/mcp-servers.md`              | Any change to MCP transport handling, lifecycle, or tool surface.                                                                                                                                                                                                                                                                                                   |
| `AGENTS.md`                        | Any architectural change: new subsystem under `src/`, new major integration point, new config-layer concern. Future AI collaborators read AGENTS.md before they read any other doc.                                                                                                                                                                                 |
| `internal/roadmap.md` (gitignored) | Working plan + Prove-or-Prune Ledger — update verdicts each release; NOT shipped publicly (a stale public roadmap misleads users; forward-looking statements live only here)                                                                                                                                                                                        |

### Sanity check (quick)

Before tagging, run:

```bash
grep -l "vX.Y\|<headline feature name>" docs/ README.md AGENTS.md
```

If the headline feature of the release doesn't appear in at least `docs/overview.md`, `README.md`, and the feature's subsystem doc, the release isn't ready to tag.

### Automated checks (CI)

- `npm run check` must pass on main before the release commit.
- The publish workflow (`.github/workflows/publish.yml`) runs on tag push. Don't push the tag until `npm run check` is green locally.
- A format drift in a new test file or doc will cause CI's format-check job to fail even if Publish succeeds — run `npx prettier --check 'src/**/*.ts'` locally before committing.

### Why this matters

In v0.66 the Typed Sub-Agent Facets feature shipped without appearing in `docs/overview.md`, `docs/slash-commands.md`, `docs/agent-mode.md`, or `docs/configuration.md` — a user who only reads the docs would have no idea the feature existed. The docs-sync step is the difference between "we shipped" and "users can find it."

## Building and packaging

```bash
npm run build     # Compile TypeScript + bundle + copy grammars
npm run package   # Build + create .vsix package for distribution
```

## Adding a new tool

1. Define the tool schema in the matching subsystem file under `src/agent/tools/` (or a new one) — `tools.ts` is only the composer that spreads the per-subsystem arrays into `TOOL_REGISTRY`
2. Implement the executor function
3. Add to `TOOL_REGISTRY` array
4. If the tool needs approval, set `requiresApproval: true`
5. If the tool needs special handling (like `ask_user`), add a case in `executor.ts`
6. Add tests in the appropriate `.test.ts` file
7. Update `docs/agent-mode.md`'s tool table, `docs/tools-reference.md`, and the tool count pinned in `tools.test.ts` (the README carries only the count)
8. Run `npm run bump` to update tool counts everywhere

## Debugging methodology

Most of SideCar's subtle failures live in the interaction between the agent loop and a
specific model runtime, where a unit test can't see them. This is how they get found:

- **Reproduce at the lowest layer first.** Before blaming SideCar, hit the raw API
  (`curl` / a small script against Ollama's `/api/chat`). If it fails there, it isn't our code.
- **Bisect one variable at a time** — tool count, angle-brackets in schemas, streaming vs.
  not, `think` on/off, minimal vs. full system prompt. One change per run.
- **Differential across models** — the single most useful move. Run the same failing case on a
  second model: fails on both → SideCar; fails on one → that model/runtime.
- **Read trajectories, not pass/fail.** The failure _reason_ and the event sequence (which
  tools were called, was the answer in `thinking`, did it thrash) is where the bug is.
  Pass/fail alone repeatedly mischaracterizes the cause.
- **Instrument when the minimal repro won't trigger.** Add temporary `console.error` DIAG logs
  at the exact yield/dispatch point, run the real case, read the numbers, then **revert the
  instrumentation** (`git checkout <file>`). Never ship DIAG.
- **Log full stdout/stderr to files** and read the whole thing — don't `grep` diagnostics away
  before you've seen them.
- **Correct the record when a hypothesis is disproven.** State it plainly and narrow the
  search. A wrong-but-explicit hypothesis is progress; a vague one isn't.
- **A bug found via eval is a real product bug.** Fix it in the product _and_ add a fast unit
  test that pins the fix — the parser/dispatch/loop logic is unit-testable even when the live
  condition is rare and stochastic.

## Eval-harness principles

The eval harness (`tests/llm-eval/`) measures whether a model can _address the task_, played
by a cooperative user. Keep it that way:

- **Assertions tolerate paraphrase.** `finalTextContains` accepts any-of synonym groups
  (`[['greet','hello','welcome']]`), not brittle literals. Keep specific-value and identifier
  checks strict; loosen only paraphrasable concepts.
- **The harness answers `ask_user`.** A clarifying question is legitimate agent behavior —
  better than guessing wrong or thrashing — so the harness plays a helpful user via `clarifyFn`
  and lets the model continue. Cases can supply a specific `clarifyResponse`.
- **Thinking is left on.** It used to be disabled for eval speed
  (`SIDECAR_DISABLE_THINKING=true` in the `eval:*` scripts) on the belief it gave no
  agentic-accuracy gain. That made every local number measure a configuration nobody ships,
  so the flag was removed; evals now run the same way users do. Re-baseline before comparing
  against any figure recorded earlier.
- **Baselines.** `qwen2.5-coder:7b` is the reliable local agent baseline (confirm a change is
  safe against it); `qwen3.5:latest` is a good stress model (it exercises the fragile
  Ollama-runtime paths). Model-specific findings live in the eval notes / project memory.

## Code style

- TypeScript strict mode
- No unnecessary abstractions — three similar lines > premature helper
- Use `constants.ts` for magic numbers, not inline values
- Validate at system boundaries (user input, LLM output), trust internal code
- Security: always sanitize paths, never auto-approve tools without UI

## Coverage Plan

_(Moved from the retired public ROADMAP, 2026-07-24.)_

**Enforced floor (v0.114)**: CI ratchet at `statements 70 / branches 63 / functions 67 / lines 71` (`COVERAGE_THRESHOLDS` in `vitest.config.ts`). VS Code lifecycle files (`extension.ts`, `chatView.ts`, `activation/`, `ui/`, `views/`, `commands/`) and non-behavioral code (`types.ts`, `constants.ts`, mocks, `chatWebview.ts`) are excluded from the denominator so the metric reflects test-worthy logic, not file-count accounting. RAG-eval ratchet active since v0.62: `meanPrecisionAtK ≥ 0.45`, `meanRecallAtK ≥ 0.95`, `meanF1AtK ≥ 0.55`, `meanReciprocalRank ≥ 0.90`.

**Policy**: every new source file lands with ≥80% coverage; the ratchet floor guards already-covered code against regression. Branch coverage carries the lowest floor because error paths and concurrent races are legitimately harder to exercise. Most recent reported measured full run was **80.0 / 70.99 / 81.4 / 81.25** — above floor on all four.

**Enforcement**: CI runs `vitest run --coverage` against `COVERAGE_THRESHOLDS`; any PR that drops a metric below the floor fails. Error-path and concurrent-race branches are the remaining gap — every new test suite deliberately targets those.
