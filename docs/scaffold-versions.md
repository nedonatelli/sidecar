---
title: Scaffold Versions
layout: docs
nav_order: 16
---

# Scaffold Versions — the tracked registry

The **scaffold** is SideCar's harness around the model: the verification stack
(completion gate, critic, regression guards), the gates (impact, numerical,
analytic-bound), the guards (keep-best ratchet, injection guard), and the
tool-call repair. A benchmark number (BFCL, SWE-bench resolve/lift) is only
meaningful if you know **which scaffold produced it** — the scaffold evolves,
and a `scaffold-on = 14%` from one version isn't comparable to another's unless
the versions (and the active-mechanism snapshot) match.

This doc is the human-facing registry. The machine-readable source of truth is
[`src/agent/scaffoldVersion.ts`](https://github.com/nedonatelli/sidecar/blob/main/src/agent/scaffoldVersion.ts) (`SCAFFOLD_VERSION`

- `describeScaffold`), stamped into every `run.manifest.json` and every ablation
  report.

## Versioning scheme (semver)

The version captures the **implementation** behind the mechanism flags;
`describeScaffold` captures **which flags were on**. **Two runs are comparable
iff both match.**

| Bump              | When                                                                                                                                      | Comparability                                        |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| **MAJOR** `X.0.0` | A mechanism is added/removed, or its verification **semantics** change (new gate, changed gate/repair logic, changed do-no-harm behavior) | Cross-MAJOR results are **not** directly comparable  |
| **MINOR** `x.Y.0` | A new mechanism ships behind a flag (default OFF), or a default arm composition changes                                                   | Comparable when the active-mechanism snapshots match |
| **PATCH** `x.y.Z` | Tuning _within_ a mechanism (a threshold, a reprompt string) — no change to which mechanisms run                                          | Comparable; note the patch when reporting            |

**Discipline:** the PR that changes a scaffold mechanism bumps `SCAFFOLD_VERSION`
and adds a section here and to the changelog in `scaffoldVersion.ts`; a release
notes the bumps it ships in `CHANGELOG.md`. Leaving it to release time let
5.1.2 cover a week of changes (see 5.1.3). What counts is listed in
[AGENTS.md](https://github.com/nedonatelli/sidecar/blob/main/AGENTS.md#scaffold-version).

## Registry

### 8.3.5 — A rewrite is refused only when it undoes an edit (2027-01)

PATCH: the edit-over-rewrite guard is narrowed to the case it exists for. The
prompt and the catalog are unchanged.

- **What changed:** once a model had used `edit_file` on a file, every later
  full `write_file` to it was refused, followed by a "STOP calling
  write_file" nudge. SideCar now records each edit's `search` and `replace`
  text, and refuses a rewrite only if it undoes one of those edits: the
  edit's old text is back and its new text is gone (or, for an edit that
  deleted text, the deleted text is back). The refusal names the edit. A
  rewrite that undoes none is applied and becomes the file's new starting
  point, and the file's lock and edit record are cleared. Without a record of
  the edits, every rewrite is refused as before (#692).
- **Why:** the guard was added for a write → edit → write loop that kept
  putting back a syntax error. It couldn't tell that loop from a deliberate
  redesign of a file the model wrote itself.
- **Evidence:** the guard fired 12 times in 9 of 128 recorded Terminal-Bench
  runs, 11 of them on a file the run created (solver and build scripts), and
  in 10 the model had run the file since its last edit. In the #691 focused
  `photonic-waveguide-routing` run (`qwen3.8:27b`), the model wrote
  `solve.py`, ran it, edited it, then rewrote it with a new route plan; the
  guard refused the rewrite and the redesign never ran. Checked against that
  run's captured calls, the rewrite contains neither the edit's old text nor
  its new text, so the new rule applies it.
- **Harnesses:** every run in which a model rewrites a file it has edited.
- **Evals:** model-free. Unit tests cover a redesign applied and the lock
  cleared, a rewrite that keeps the edit, a rewrite that brings back replaced
  or deleted text refused with the edit named, CRLF/LF comparison, no record
  refusing as before, and a later guard's refusal leaving the lock in place.

### 8.3.2 — The workspace root's absolute path (2026-12)

PATCH: the #503 path rewrite is extended. The prompt and the catalog are unchanged.

- **What changed:** #503 reads an absolute path inside the workspace as the
  relative path it names, but the root itself had no relative form, so
  `list_directory` on the root's absolute path was refused with "absolute
  paths are not allowed". It now lists `.`, with a note saying so. The file
  tools (`read_file`, `write_file`, `edit_file`, `delete_file`) on the root
  are refused without running, and the message says the path is the
  workspace root, a folder, and to name a file inside it (#679).
- **Evidence:** in the #676 Terminal-Bench runs (`qwen3.8:27b`, 6 runs), 4
  runs called `list_directory /app` and were refused; the model fell back to
  `ls` through `run_command`.
- **Harnesses:** SWE and agent-eval runs see the change only when a model
  names the root's absolute path.
- **Evals:** model-free. Unit tests cover the root on POSIX and Windows
  forms, a root reached through a link, and the executor listing `.` for
  `list_directory` and refusing the file tools without running them.

### 8.3.0 — Models that accept images can look at them (2026-12)

MINOR: a tool is added to the catalog for models that accept images. The prompt is unchanged.

- **What changed:** a new `view_image` tool takes a path and a question; the
  image goes to the vision model in a call of its own (tool results are text),
  and its answer is the result. `analyze_screenshot` only returns a pass/fail
  verdict against criteria, so a model could not read a drawing's dimensions
  or a chart's values. `view_image` is offered whenever the model accepts
  images; the browser and verdict tools stay behind
  `sidecar.visualVerify.enabled`. Vision support now comes from Ollama's
  `/api/show` `capabilities` (cached with the context-window and thinking
  probes); the model-name list is the fallback, and it matched none of
  qwen3.8, qwen3.5, gemma4 or devstral, which all report `vision`.
  `analyze_screenshot` takes absolute paths inside the workspace, with
  `read_file`'s containment and credential rules (#669).
- **Harnesses:** the SWE catalog excludes `view_image`, so SWE runs see the
  same catalog as 8.2.5. The agent-eval harness asks Ollama about vision before
  each case, so every case gets the same catalog.
- **Evals:** model-free. Recorded `/api/show` capability lists from Ollama
  0.40.25 drive the detection tests; `analyze_screenshot` and `view_image` run
  on a real PNG by absolute path with the model call stubbed, and the catalog
  test checks `view_image` is offered to `qwen3.8:27b` and not to
  `qwen3-coder:30b`.
- **Measured live (2026-12-30, #676):**
  - **Agent eval, `qwen3.5:9b`, 3 rounds:** main 251/258, this change
    250/258. No harm; no case has an image.
  - **Terminal-Bench, `qwen3.8:27b`, the 3 image tasks × 2 runs:**
    `view_image` was called 7–27 times a run. Tests passed rose from 0/8,
    0/3, 1/9 to at best 1/8, 1/3, 8/9, but no task was solved.

### 8.2.6 — Paths that start with the workspace's own name (2026-12)

PATCH: the file tools' path checks are extended. The prompt is unchanged.

- **What changed:** a relative path whose first segment is the workspace
  folder's own name, when the workspace has no folder of that name, is treated
  as the slip it is (#670). The model knows a file belongs at
  `/app/answer.py`, drops the slash, and writes `app/answer.py`, which from the
  root `/app` used to land at `/app/app/answer.py` and report success.
  `write_file`, `edit_file` and `delete_file` now refuse it, naming the root
  path and `./app/answer.py` for a new `app/` folder on purpose. Refused, not
  redirected, because `mylib/__init__.py` in a workspace named `mylib` is how a
  new Python package starts. `read_file` reads the root file when it exists and
  says so. With a real folder of that name nothing changes. The name is
  `ToolRuntime.workspaceName` when set (the Terminal-Bench runner works on a
  host copy mounted at `/app`), else the root's folder name.
- **Evals:** model-free tests on a real temp workspace named `app`. In the
  Terminal-Bench pilots (#665), 5 of 397 file-tool calls in 3 runs used an
  `app/…` path and reported success; in two runs the graded file was never
  where the grader looked.

### 8.2.5 — read_pdf reads PDFs again (2026-12)

PATCH: an existing tool is repaired. The prompt is unchanged.

- **What changed:** `pdfSource.ts` loaded `pdf-parse` the 1.x way, a function
  export that 2.x (in `package.json` since the 2.x upgrade) no longer has, so
  every `read_pdf`, `index_pdf` and `extract_constraints` PDF read threw. The
  tool caught it and returned the error as an ordinary result, so the run
  recorded a success (#668). The loader now uses 2.x's `PDFParse` class. In the
  packaged extension two more things were missing: pdf.js reads `DOMMatrix` at
  load from the native `@napi-rs/canvas`, which the `.vsix` doesn't ship (now
  stubbed; text extraction renders nothing), and its in-process worker
  `pdf.worker.mjs`, now copied beside `dist/extension.js` by `npm run bundle`.
  `read_pdf` and `index_pdf` throw on failure, so a failed read is an error.
- **Evals:** model-free. A real two-page PDF fixture is parsed through the real
  package by the tool executors and by an esbuild bundle with no
  `node_modules`; all six executor cases fail on the previous code, and the
  bundle case fails without the stubs. In the Terminal-Bench pilots (#665), all
  5 `read_pdf` calls on a PDF had failed as successes.

### 8.2.4 — Thinking-only re-prompts count reasoning in a row (2026-12)

PATCH: the thinking-only re-prompt's budget is re-keyed. The prompt is unchanged.

- **What changed:** a turn that only reasons (no reply, no tool call) is
  re-prompted to act at most twice in a row, counted since the last turn that
  made a tool call. It was twice per run, so a long run spent both early and a
  later thinking-only turn was promoted to the reply and ended the run,
  usually mid-sentence (#666). A model that reasons without calling a tool
  still stops after two, as #506 intended. A run that ends naturally on
  promoted thinking now carries `endedOnPromotedThinking`; the SWE harness adds
  `promotedThinking=1` to the run's `TERMINATION` line and the field to its
  prediction record.
- **Evals:** a replay of the rule over recorded runs, no GPU. Of 1,973 SWE runs
  that used the #506 rule, 46 end on promoted thinking (qwen3.8:27b 31 of 105);
  the new rule changes 43. Those runs leave an empty patch in 26 of 46 (57%),
  against 8% for runs never promoted. In the Terminal-Bench pilot, 9 of 18
  qwen3.8:27b runs end this way and 8 change. Runs whose promoted turns came
  after thinking-only turns with no tool call between (8 SWE, 1 TB) stop at the
  same turn. Measured live by the TB pilot rerun and a Lite harm check.

### 8.2.3 — Scratch cleanup catches more leftovers (2026-12)

PATCH: the end-of-run scratch cleanup's file rules widen. The prompt is unchanged.

- **What changed:** three gaps from #662. More names mark a created script as
  scratch: a `repro`, `reproduction` or `scratch` word anywhere in the name
  (`tmp_reproduce_issue.py`, `simple_repro.py`), and at the workspace root a
  `tmp_` / `temp_` prefix, more digging verbs (`inspect_`, `trace_`,
  `understand_`) and a `_test` / `_debug` / `_verification` suffix
  (`comprehensive_test.py`). A file that stays keeps a candidate only when it
  names its file, imports it, or quotes its module path, so a function called
  `test_union_issue` no longer keeps `test_union_issue.py`. A repro-named
  script under a test directory now moves when it defines no tests.
- **Evals:** none on the GPU. A replay of the cleanup's selection over the
  Lite-300 patches of all 10 models (2,612 patches, 832 resolved): resolved
  patches leaving a scratch-like script 50 → 32; files moved 46 → 154; of the
  108 newly moved, none is a file the reference patch creates and none is
  imported or named by a file that stays.

### 8.2.2 — Malformed tool names salvaged (2026-12)

PATCH: the existing salvage of call-expression tool names recognizes more shapes.

- **What changed:** Ollama's parser sometimes hands `qwen3.5` calls with the
  whole call in the name and empty arguments (#657). The bare form
  (`read_file(path="x")`) was already salvaged. Now the same form with
  leftover closing tags (`\n</parameter`) is too. A name cut off mid-call,
  or holding a shell command line, still doesn't run, but its error now says
  how to make the call (arguments in the arguments object; shell commands
  through `run_command`) instead of "not in the tool catalog".
- **Evals:** agent eval on `qwen3.5:9b` with thinking off, against 8.2.1:
  runs with a malformed name that still fail (6/258 on main), and the full
  score (242/258 on main).

### 8.2.1 — Kickstand removed (2026-12)

PATCH: one name dropped from the system prompt.

- **What changed:** the base system prompt's "Backends" line no longer lists
  Kickstand, which SideCar no longer supports (#658). Its three LoRA tools
  were offered only when the backend was Kickstand, so no eval's tool list
  changes.
- **Evals:** none. The prompt loses one name from a capability list, which
  only the `backends-list` identity case asks about; that case's pattern
  is updated.

### 8.2.0 — Thinking levels, sent where the model accepts them (2026-12)

MINOR: a new setting whose default sends the requests sent before.

- **What changed:** `sidecar.thinking.effort` (env `SIDECAR_THINKING_EFFORT`
  for headless runs) sets how much the model thinks. On Ollama it is sent as
  `think`, only when the model's `/api/show` lists the level; on
  OpenAI-compatible servers as `reasoning_effort`; on Anthropic and Bedrock as
  `output_config.effort`. A server that refuses the field gets the request again
  without it, and that model isn't sent it again. The chat header's on/off
  switch is now a level picker that offers the current model's levels.
- **Default change:** with thinking off (`off`, or `ollama.disableThinking`),
  an Ollama model that can't stop thinking, such as Muse Glimmer 1.5, gets its
  lowest level instead of `false`, which it takes without an error but keeps
  thinking.
- **Why:** every Muse Glimmer 1.5 result was at its highest level, xhigh, its
  default, with no way to try lower levels (#655).

### 8.1.13 — A "no change needed" answer is checked, not told to use tools (2026-12)

PATCH: only runs where the model declines a change request, or quotes code
the file already holds, change.

- **What changed:** a text-only turn that says no change is needed, after the
  model read files and with nothing changed since a change request, gets the
  already-done check (make the change, or quote the lines that already do it)
  instead of "[No tools called] … you described what to do". Once: the answer
  after it stands. The unapplied-edit hint is skipped when every code block it
  would flag is already in a file the model read since the request and nothing
  has changed.
- **Why:** in `no-op-recognition` on ministral-3 the generic reprompt followed
  a correct "No changes are needed" in all 35 recorded trials, and the 6 that
  failed were the model making an unrequested edit after a nudge (#653).

### 8.1.12 — Absolute paths inside the workspace are read as relative (2026-12)

PATCH: only file-tool calls that were refused with "absolute paths are not
allowed" change.

- **What changed:** before dispatch, an absolute `path` given to `read_file`,
  `write_file`, `edit_file`, `delete_file` or `list_directory` that points
  inside the workspace becomes the relative path it names, with a note in the
  result. On Windows the Git Bash forms count: `/c/…` is `C:\…` and `/tmp/…` is
  the temp folder. Every relative-path check still runs on the result, so a path
  that leaves the workspace through a link is refused as before.
- **Why:** 226 of nemotron-3.5-lightning's 288 absolute-path refusals in
  Lite-300 were files inside its own workspace, spelled as `pwd` printed them
  (#503).

### 8.1.11 — Copilot pairs tool calls with their results (2026-12)

PATCH: only Copilot requests whose history holds a broken pair change.

- **What changed:** the Copilot backend runs the pairing repair from 8.1.8
  before converting to `vscode.LanguageModelChatMessage`.
- **Why:** Copilot forwards to OpenAI- and Anthropic-hosted models, which refuse
  a call with no result and a result with no call (#642).

### 8.1.10 — Orphaned tool results keep Anthropic's block order (2026-12)

PATCH: only a message holding an orphaned tool result beside a valid one
changes.

- **What changed:** the pairing repair puts the text it makes from an orphaned
  result after the results that stay and before any other text. It used to
  stay in the orphan's place.
- **Why:** the Messages API, which Anthropic and Bedrock use, refuses a message
  whose `tool_result` blocks do not come first (#642).

### 8.1.9 — OpenAI-compatible backends pair tool calls with their results (2026-12)

PATCH: Ollama runs are unchanged. On the OpenAI-compatible backends, only
histories holding a broken pair or an assistant turn with neither text nor tool
calls change.

- **What changed:** `toOpenAIMessages`, which OpenAI, Groq, Fireworks,
  OpenRouter, Gemini and Kickstand all use, runs the pairing repair from 8.1.8.
  An assistant turn with neither text nor tool calls is sent with `content: ""`
  instead of `null`.
- **Why:** the Chat Completions API refuses a tool message with no call before
  it, a call no tool message answers, and `null` content without `tool_calls`
  (#642).

### 8.1.8 — Ollama pairs tool calls with their results (2026-12)

PATCH: comparable with 8.1.7 except where a history holds a tool call without
its result or a result without its call, and in one-shot calls with
`sidecar.ollama.disableThinking` on.

- **What changed:** before a request to the native Ollama backend, a tool call
  with no result in the next message gets a placeholder result, and a tool
  result whose call is gone is sent as user text (`[earlier tool result]`).
  The Anthropic and Bedrock backends already did this; the repair now lives in
  `src/ollama/toolPairing.ts`. With thinking off, one-shot calls (commit
  messages, summaries, conflict resolution) send `num_predict` set to their
  output limit.
- **Why:** an audit of each backend against its provider's API (#642). Ollama
  rendered a broken pair into the prompt as if it were real. The cap is left
  off with thinking on, because thinking counts against `num_predict` and a
  small cap could leave an empty answer (#421).

### 8.1.7 — Ollama tool results name their tool (2026-12)

PATCH: comparable with 8.1.6 except on Ollama, where a model's chat template
may now show the tool name or call ID next to each tool result.

- **What changed:** the native Ollama backend sends `tool_name` and
  `tool_call_id` on every tool message, and an `id` on every tool call. Before,
  a tool message carried only its content.
- **Why:** on Ollama 0.40.25, `muse-glimmer-1.5:30b` answered every request
  holding a tool result with a 500 ("tool message has no name or call ID"): 84
  of 87 agent-eval cases and all 238 finished Lite-300 runs failed on it.

### 8.1.6 — a full context window no longer ends the run (2026-12)

PATCH: comparable with 8.1.5, except that thinking models compact later and
runs that used to stop at the budget now continue.

- **What changed** (#639):
  - A turn's thinking is no longer counted toward the prompt budget unless it
    becomes the reply; no backend sends it back. The measured anchor is the
    prompt alone, not prompt plus output.
  - When summarizing and compressing leave the prompt over the budget, the
    oldest tool-call/result pairs are dropped (the task and the last four
    messages are kept) down to 85% of the budget, and oversized tool results
    are shortened if that is not enough. The run ends only if both fail.
  - A thinking-only turn promoted to the reply once the re-prompts are spent
    keeps only its last 4,000 characters; a 137K-character trace used to go
    into history whole.
- **Why:** 8 of 81 `qwen3.5:9b` runs at 64K stopped with "token budget
  exceeded", 3 after one long thinking turn and 5 with a full window.

### 8.1.5 — qwen3.5:9b at a 64K window (2026-12)

PATCH: comparable with 8.1.0 for every model but qwen3.5:9b.

- **What changed** (#248): `qwen3.5:9b`, the new default model, is capped at a
  64K window, as `llama3.2` already was. A SWE run on Ollama with a model capped
  below 128K now budgets its history for the cap, as `SIDECAR_SWE_CONTEXT_TOKENS`
  does; before, Ollama loaded the smaller window while the loop planned for 128K.
- **Not comparable:** `qwen3.5:9b` results from earlier versions ran at 128K
  unless the manifest records `contextTokens`.

### 8.1.4 — settings by chat (2026-12)

PATCH: comparable with 8.1.0.

- **What changed** (#543):
  - `get_setting` and `update_setting` keep their parameters when the local tool
    catalog is trimmed, and `get_setting` joins the read tier.
  - `get_setting` can search settings by topic. Both tools say when a setting does
    not exist, and `update_setting` refuses it.
- **Agent eval**, 3 trials per case against the v0.138.0 baselines, 83 shared
  cases: ministral-3 224/249 (baseline 224), gemma4:31b 245/249 (baseline 246).
  Neither model called a settings tool outside the settings cases.
- **Settings cases**, 10 trials each after the last fix: 29/30 on ministral-3 and
  30/30 on gemma4:31b. Asked for a setting that does not exist, neither changed a
  different one.

### 8.1.3 — edit_file matching fixes (2026-12)

PATCH: comparable with 8.1.0.

- **What changed** (#572):
  - "No change needed: … already contains the result" needs more than the
    replacement existing somewhere in the file: this run's own edit wrote it, or
    it stands in the one place that best resembles the search.
  - The indentation tier counts only usable candidates, so one usable match is
    no longer refused as "appears 2 times", and takes its step from the matched
    region. One tab-led line no longer makes it write tabs.
  - An exact match in a file with mixed line endings keeps its own lines' ending.
  - A search ending in a space no longer matches up to the middle of a line.
  - Audit mode refuses a no-op and unencodable text, and logs `edit_outcome`.
- **No canary:** every Lite-300 seed-11 `edit_file` call whose file could be
  rebuilt (13,002 of 13,103, 10 models) gives the same match before and after.
  The "already applied" change could touch at most 28 of 4,407 recorded
  scaffold-7 runs.

### 8.1.2 — background commands under cmd.exe (2026-12)

PATCH: comparable with 8.1.0. Eval runs use bash, where nothing changes.

- **What changed** (#626): with cmd.exe as the session's shell, a background
  `run_command` holding double quotes reaches the program as written. It was
  escaped in a form cmd.exe does not read, and printed nothing.

### 8.1.1 — streaming fixes (2026-12)

PATCH: comparable with 8.1.0.

- **What changed** (#564, #558):
  - The forced final answer (after the iteration cap or a stuck stop) is sent
    with the run's own system prompt plus the safety rules. It used the shared
    client's prompt, so a sub-agent or facet answered as the main chat. It also
    ends when the backend goes silent for `sidecar.requestTimeout`, keeping the
    text that arrived.
  - A turn whose tool-call arguments are still arriving renews the stall timer.
    It was aborted as a stall after 120 s, and the retry repeated the same call.
  - Ollama's `num_predict` counts the tool catalog as part of the prompt.
- **No canary:** the forced final answer runs with tools off after the run has
  ended, so it cannot change a patch. The output cap differs only when the
  prompt leaves under 32K tokens of the window: in Lite-300, 4 of 304
  gemma4:e4b runs and 10 of 303 qwen3.5:9b runs ever passed 100K tokens.

### 8.1.0 — run-status notes, default off (2026-12)

MINOR: a new mechanism behind a default-off flag. Runs with it off are
comparable with 8.0.0; the descriptor's `runStatusNotes` feature says which.

- **What changed** (#631): `sidecar.scaffolding.runStatusNotes` tells the model
  how much of its run is left. When the iterations left first fall to a quarter
  of the limit, and again at 10, one line is appended to that turn's last tool
  result ("[Run status: iteration 113 of 150, 37 left. …]"). With a deadline
  (`AgentOptions.deadlineAt`, which the SWE driver sets from its per-task
  timer) the line also gives the minutes left, and fires at a quarter of the
  time and at 5 minutes. Each threshold fires once; nudge source `run-status`.
- **Eval:** `SIDECAR_SWE_RUN_STATUS=1` turns it on in every arm (`=0` off;
  manifest `runStatus`). Before this, the model was told none of its limits;
  4,596 scaffold-7 runs hit the iteration cap 358 times and the per-task timeout
  52 times. A paired gemma4:e4b canary on cap and timeout tasks decides the
  default.

### 8.0.0 — a spent tool is withdrawn, and budgets are enforced with cycle detection off (2026-12)

MAJOR: budget enforcement changes what it does, and SWE runs, which switch
cycle detection off, are now subject to it. Results with cycle detection off
are not comparable with 7.0.x.

- **What changed** (#510): when a tool has been refused 3 times because its
  budget is spent, it is removed from the tool catalog for the rest of the run,
  and the refusal that removes it says so. A text-form call to it is still
  parsed, so it is refused and counted. The run stops when a turn calls only
  refused tools and one of them is withdrawn and has been refused 4 times;
  before any edit, the #222 nudge comes first. That stop
  (`stopForSpentBudget`) no longer lives in `detectCycleAndBail`, so
  `SIDECAR_DISABLE_CYCLE_DETECTION` does not turn it off. A shell search
  refused under grep's budget withdraws `grep`, not `run_command`.
- **Why:** with cycle detection off nothing enforced a spent budget.
  In Lite-300 (seed 11) the old stop point was reached in 165 of
  nemotron-3.5-lightning:30b's 290 scored runs, and 98 of those went on
  calling spent tools until the 150-iteration cap; 56 runs for qwen3.5:9b
  (9 to the cap) and 85 for bonsai-2:4b (15). Stopping there would
  have cut off 50 nemotron and 35 qwen3.5:9b runs that went on to apply an
  edit, 5 of which resolved for each, so the tool is withdrawn rather than
  the run stopped.
- **Eval impact:** expected on nemotron-3.5-lightning:30b, qwen3.5:9b and
  bonsai-2:4b (fewer runs to the iteration cap, shorter runs); about nothing on gemma4:31b,
  qwen3.8:27b and qwen3-coder:30b, which reach the old stop point in 0–4 runs.
  Product runs (cycle detection on) stop one refused call later than before.

### 7.0.63 — run endings: Stop during a gate, error-path cleanup, steers, compression anchor (2026-12)

PATCH: no mechanism in the scaffold descriptor is added, removed or
re-defaulted. Comparable with 7.0.62, noting the patch.

- **What changed** (#561, #567):
  - A Stop that lands while a completion-gate hook is checking ends the run
    `aborted`, not `natural`, so the keep-best ratchet no longer runs on it.
  - A run that ends on a backend error (a 502, an Ollama parse error) cleans
    up its scratch, as every non-abort ending does. One helper decides this
    for both the normal and the error path.
  - Sub-agents inherit `skipScratchCleanup` and `scratchCleanupOnAbort`.
  - A mid-run steer is appended to the gates' and scratch cleanup's copy of
    the request, not only to `userRequestText`.
  - The planner's `@no-plan` check reads the run's request, not the newest
    user message (which, after a nudge, is the nudge).
  - The failure bucket and next-step suggestions count this run's tool calls,
    kept on the loop state, not the copied chat history.
  - Post-tool compression keeps the measured token anchor, as pre-turn
    compression does, instead of falling back to the character estimate.
- **Eval impact:** post-tool compression fired in 227 of 5,069 recorded SWE
  runs at scaffold 6 and later (914 firings; 109 of 303 runs on
  gemma4:26b-a4b). Backend-error endings: 146 runs, 5 of which shipped a
  scratch file. Sub-agents: 6 runs. A Stop during a gate check: 0. Steers,
  `@no-plan` and earlier-run history cannot occur in evals; the failure-count
  change alters only the end-of-run label.

### 7.0.62 — one context window for the budget and the request (2026-12)

PATCH: no mechanism in the scaffold descriptor is added, removed or
re-defaulted. Comparable with 7.0.57, noting the patch (7.0.58-7.0.61 are
#624, #625, #627 and #628).

- **What changed**: for Ollama, the chat's context budget is the `num_ctx`
  the request sends, read from the backend, on any host; it was computed
  separately and, for a remote server, without the per-model cap, so it
  budgeted 262K against a 131K request. `sidecar.contextLimit` can lower the
  budget but no longer raises it past that window. OpenRouter, Groq,
  Fireworks and self-hosted OpenAI-compatible servers are asked for the
  model's window through their own models URL, and the answer is cached;
  Gemini and api.openai.com are not asked (#558).
- **Eval impact:** none. Evals size their budget without
  `getModelContextLength` or `resolveContextBudget`; the request's `num_ctx`
  is unchanged.

### 7.0.61 — retrieval indexes: cache pairing, stale files, prose sync, PDF passages (2026-12)

PATCH: no mechanism in the scaffold descriptor is added, removed or
re-defaulted. Comparable with 7.0.57, noting the patch (7.0.58-7.0.60 are
#624, #625 and #627).

- **What changed**: the file-embedding and Project Knowledge caches write
  their vectors first and then a meta file that records a hash of them;
  restore refuses a pair whose hash or length does not match, so one
  window's file list can no longer sit beside another's vectors. A cache
  written before this change is rebuilt once. Files deleted while VS Code
  was closed are dropped from the embedding index at startup, in one
  compaction. The prose-chunk retriever is kept for the session instead of
  rebuilt every turn, re-syncs at most once a minute, and skips files over
  100 KB. In editing turns a PDF passage keeps its text instead of
  collapsing to the PDF's path (#559).
- **Eval impact:** none. SWE runs build their symbol index in memory with
  their own cache files and index no PDFs; the agent eval does not run the
  prose-chunk retriever.

### 7.0.60 — memory stores across windows, issue-fetch cache, conflict markers (2026-12)

PATCH: no mechanism in the scaffold descriptor is added, removed or
re-defaulted. Comparable with 7.0.57, noting the patch (7.0.58 and 7.0.59
are #624 and #625).

- **What changed**: each change to remembered instructions or pins re-reads
  the file and applies itself to that copy, under a lock shared with other
  windows (`<file>.lock`); a window keeps one remembered-instructions store
  for the chat panel and the MCP server. A store used to write its startup
  copy over everything saved since. A cancelled turn's issue fetch is not
  cached, and a network failure or timeout is kept for 60 s instead of 5
  minutes. A conflict marker must be exactly seven characters followed by a
  space or the end of the line, so a `==========` heading underline no longer
  ends the "ours" side (#568).
- **Eval impact:** none. Evals start with no remembered instructions, pins or
  issue trackers, and no eval parses merge conflicts.

### 7.0.59 — shell output caps, background directory, encodings (2026-12)

PATCH: no mechanism in the scaffold descriptor is added, removed or
re-defaulted. Comparable with 7.0.57, noting the patch (7.0.58 is #562/#565
tool correctness).

- **What changed**: commands run in the VS Code terminal now have the same
  head-and-tail output cap as the hidden shell, through one shared helper
  (`CappedOutput`); they had none. A background command starts in the
  directory the foreground shell is in, so `cd frontend` then a background
  `npm run dev` runs in `frontend`. Shell output is decoded as UTF-8 across
  reads, so a character split between two reads no longer becomes two
  U+FFFD. A UTF-16 file with a byte-order mark is read as UTF-16 and written
  back the same way; it was read as cp1252. The thinking log gets one entry
  per turn instead of one per streamed token (#565, #567).
- **Eval impact:** none expected. SWE runs use the hidden shell, whose cap
  is unchanged, start no background commands, and rarely print a multi-byte
  character split across two reads.

### 7.0.58 — tool correctness: paths, run_tests in a shadow, git calls (2026-12)

PATCH: no mechanism in the scaffold descriptor is added, removed or
re-defaulted. Comparable with 7.0.57, noting the patch.

- **What changed**: a file path is refused for traversal only when a segment
  is a parent reference, so catch-all route files like
  `app/[...slug]/page.tsx` are no longer refused; a segment of dots and
  spaces (`.. `, `...`), which Windows treats as `..`, is now refused (#562).
  run_tests detects the test runner in the run's own tree, so a shadow or
  fork that adds a runner config finds it (#562). Git calls end when the run
  is stopped; push and pull time out after 5 minutes and fail at once
  instead of waiting on a credential prompt nobody can see; `git_diff`
  and `git_status` read past 1 MB and truncate; `git_pull` pulls from the
  branch's upstream with or without `rebase`; `git_log` returns up to 200
  commits as described (it stopped at 50); `git_search_history` clamps
  `max_results` to a whole number from 1 to 100 (#565).
- **Eval impact:** none expected. SWE-bench paths have no `..` inside a
  name, the run's tree and the eval workspace are one directory, and the
  runs do not pull or ask git_log for more than 50 commits.

### 7.0.57 — shadow runs: no audit buffer, security scan of the written file (2026-12)

PATCH: no mechanism in the scaffold descriptor is added, removed or
re-defaulted. Comparable with 7.0.56, noting the patch.

- **What changed**: a fork, facet, arena or shadow run (one with its own
  tree) no longer writes into the audit buffer, which is one process-wide
  store keyed by relative path: runs writing the same file overwrote each
  other there and left every shadow diff empty. The post-write security scan
  now scans the content just written, in the run's tree or the audit buffer,
  instead of reading the main tree's copy (#560).
- **Eval impact:** none. Evals run in the main tree, where the content
  scanned is the same file as before.

### 7.0.56 — regression guard notice and the no-new-todos check (2026-12)

PATCH: no mechanism in the scaffold descriptor is added, removed or
re-defaulted. Comparable with 7.0.55, noting the patch.

- **What changed**: once a regression guard spends its attempt budget, it now
  tells the model it is giving up, once. The check for "already told" read the
  last message as a string, and in the loop it is always a block array, so the
  notice never fired. The built-in `no-new-todos` guard reads added lines only
  (the `+++ b/<path>` header matched on any edit to `TODO.md`) and also checks
  new, untracked files (#580).
- **Eval impact:** none. No eval configures a regression guard.

### 7.0.55 — scratch cleanup keeps tests beside the code they test (2026-12)

PATCH: no mechanism in the scaffold descriptor is added, removed or
re-defaulted. Comparable with 7.0.54, noting the patch.

- **What changed**: a file the run created that defines tests (`def test_…`,
  `class Test…`, `describe(`, `it(`, `test(`) is no longer moved as scratch
  when it sits below the root, or at the root beside what its name says it
  tests (`test_app.py` next to `app.py` or `app/`, `utils.test.ts` next to
  `utils.ts`). A name that says `repro`, `reproduce` or `scratch` still moves
  (#541).
- **Eval impact:** none expected. A canary of a broader version (any
  test-defining file, 55 pairs) found resolve 13 = 13 and no harm, but 31 of
  qwen3-coder's 32 kept files were root self-checks such as `test_fix.py`.
  This rule keeps none of the 129 test-defining files cleanup moved in the
  Lite-300 trajectories: all are at the root and none names anything there.

### 7.0.54 — Python column-0 re-indent only for a fully indented search (2026-12)

PATCH: no mechanism in the scaffold descriptor is added, removed or
re-defaulted. Comparable with 7.0.53, noting the patch.

- **What changed**: edit_file's Python re-indent (ML-41) re-based a
  replacement onto the search's indentation whenever any replacement line sat
  at column 0. A search that itself reaches column 0, such as one running from
  the end of a function into the next `def`, was indented whole and failed the
  syntax check. The re-indent now applies only when every search line is
  indented and the replacement starts at column 0. A match that starts inside
  a line's indentation is treated as a line start, so the indentation is no
  longer doubled (#571).
- **Eval impact:** paired Lite canary, 81 trigger tasks over 8 models, seed 11. Errors on the edits the change affects: 65/123 vs 69/122 (NULL). Resolve
  12/78 in both arms with no discordant pairs; runs breaking a passing test 14
  vs 16.

### 7.0.53 — read_file refuses a repository's git config (2026-12)

PATCH: no mechanism in the scaffold descriptor is added, removed or
re-defaulted. Comparable with 7.0.52, noting the patch.

- **What changed**: `isSensitiveFile` also matches `.git/config` and
  `.git/modules/<name>/config` by path, so read_file answers with the
  credential-file warning instead of the contents. A clone made with a token
  in its URL, or a CI checkout, keeps that token there.
- **Eval impact:** none measured. No read_file call on either path appears in
  any recorded SWE or agent-eval run.

### 7.0.52 — no scratch cleanup in a shadow run (2026-12)

PATCH: no mechanism in the scaffold descriptor is added, removed or
re-defaulted. Comparable with 7.0.51, noting the patch.

- **What changed** (#541): a run inside a shadow worktree skips scratch
  cleanup (`skipScratchCleanup`, set by the shadow sandbox). Moving a file
  into the shadow's `.sidecar/scratchpad/` took it out of the shadow's diff,
  and the worktree, scratchpad included, is removed at the end of the run, so
  the file was lost. The shadow's review is where files are dropped. The
  end-of-run note for a direct run now says how to restore a moved file.
- **Eval impact:** none. The SWE harness and the agent eval don't run in a
  shadow.

### 7.0.51 — a quoted `|` no longer turns a shell search into a command (2026-11)

PATCH: no mechanism in the scaffold descriptor is added, removed or
re-defaulted. Comparable with 7.0.50, noting the patch.

- **What changed** (#425): `isShellSearch` splits a command on `&&`, `||`,
  `;` and `|` only outside quotes. `grep -E "foo|bar" src` used to split into
  `grep -E "foo` and `bar" src`, the second is not a search command, and the
  call spent `run_command`'s budget instead of `grep`'s. A redirect to a file
  now counts as a write whatever its stream: `2>err.txt`, `&>out.txt` and
  `>>hits.txt`. `2>&1` and `2>/dev/null` are still searches.
- **Eval impact:** budget accounting only. In the Lite-300 trajectories 572
  runs have a call that moves, 2,902 calls in all (bonsai-2 1,547, qwen3.8
  703, nemotron-lightning 223, qwen3-coder 221, ministral 131); 134 of those
  runs hit the `run_command` or `grep` budget. The move cuts both ways: fewer
  `run_command` refusals, possibly more `grep` ones. The redirect change
  fires in 1 run.
- **Measured:** paired canary on the 134 budget-hit Lite-300 seed-11 tasks
  over 6 models, off (main e7256938) vs treat. Runs refused by the
  `run_command` budget 69 → 55 (19 off-only, 5 treat-only); refused
  `run_command` calls 1,393 → 1,043. `grep` refusals rose 958 → 1,435 calls
  (the searches moved there). Timeouts 46 → 34, empty patches 49 → 43,
  resolved 18 → 16 (the 3 off-only resolves diverge on volatile tool
  output). Results on #539.

### 7.0.50 — a thinking-only turn is re-prompted, not taken as the reply (2026-11)

PATCH: no mechanism in the scaffold descriptor is added, removed or
re-defaulted. Comparable with 7.0.49, noting the patch.

- **What changed** (#506): a turn with thinking but no reply text and no tool
  call used to have its thinking promoted to the reply. When tools are offered
  and the thinking is 1500 characters or more, or holds a code fence, it is now
  held back from the history, and the loop injects a `thinking-only` nudge
  telling the model nothing ran and to act. At most two per run
  (`MAX_THINKING_ONLY_REPROMPTS`). After that, and in runs with no tools,
  the thinking is promoted as before.
- **Eval impact:** fewer empty patches from thinking models that reason about
  an edit without making it. In Lite-300, 40 of qwen3.8:27b's 44 empty patches
  came from such turns. A run that used to end there now keeps working, so
  some runs are longer.
- **Measured:** canary on qwen3.8:27b, the 71 Lite-300 seed-11 tasks that
  ended with an empty patch, off (main e7256938) vs treat. Empty patches
  63 → 27 (36 tasks gained a patch, none lost one). Resolved 1 → 14 (13 gained,
  none lost). Nudges 0 → 123 in 68 runs. Timeouts 2 → 5, `incomplete` endings
  3 = 3, total task time 818 → 720 min. Results on #519.

### 7.0.49 — the completion gate waives demands it can't usefully make (2026-11)

PATCH: no mechanism in the scaffold descriptor is added, removed or
re-defaulted. Comparable with 7.0.48, noting the patch.

- **What changed** (#505): `actionableFindings` drops two kinds of finding
  before the gate fires. Findings on scratch-script names (`repro.py`,
  `reproduce_issue.py`, the names scratch cleanup moves out) are dropped, since
  testing after a throwaway script verifies nothing. Findings that need a
  command run (`needsTestRun`, `missingTest`) are dropped once no command can
  run: `run_command` and `run_tests` are both spent or not offered, or the run
  is in plan mode. Lint findings stay. Each drop is recorded as a
  `completion_gate` decision with action `waived`, counted under
  `completion_gate.waived.*`.
- **Eval impact:** fewer gate firings on models that write scratch scripts or
  spend their command budget. On Lite-300, 70 of 236 firings came after
  `run_command` stopped accepting calls, and 26 of gemma4:26b-a4b's 128 named
  only scratch files.
- **Measured:** canary on ministral-3 (seeds 11, 22) and gemma4:26b-a4b (seed
  11), off vs treat. Resolve 1 = 1, 1 = 1 and 4 → 3. Of the 26b changes, three
  split on volatile tool output before any gate event and two split at a
  scratch-only waiver, one each way: net zero from the change. On 26b, gate
  exhaustions 15 → 0, incomplete runs 15 → 0, tool calls 1445 → 1114, wall
  240 → 181 min. Results on #523.

### 7.0.48 — MSYS group cleanup leaves a reused group id alone (2026-11)

PATCH: no mechanism in the scaffold descriptor is added, removed or
re-defaulted. Comparable with 7.0.46 and 7.0.47, noting the patch.

- **What changed** (#422): on Windows with Git Bash, `ShellSession` notes
  when a tracked shell or background command exits and passes that time to
  `killMsysProcessGroup` as `leaderExitedAt`. Members that started more than
  a second after it, or whose start time `ps -l` can't give, are skipped: the
  group id was reused by another program after the exit. A group led by a
  live shell is killed as before.
- **Eval impact:** none expected. It changes only which processes are killed
  after a group id is reused, which no recorded run shows.
- **Measured:** not canaried. Unit tests cover a reused id, a live leader, an
  unreadable start time and the `STIME` parsing.

### 7.0.47 — tool failures come back as errors; get_diagnostics refuses outside the workspace root (2026-11)

PATCH: no mechanism in the scaffold descriptor is added, removed or
re-defaulted. Comparable with 7.0.46, noting the patch.

- **What changed** (#476): failures that came back as ordinary results
  (`is_error` false) now throw, so the model sees an error. That covers every
  failure path of the database tools, `mutation_test`, the `research_*`
  store, `git_commit` with nothing staged and `git_stash` with an unknown
  action. `research_log_experiment` no longer reports an experiment as logged
  when its final save failed. `get_diagnostics` refuses when the run's `cwd`
  is not the workspace root (a shadow or fork run): it used to read the main
  workspace's cached diagnostics, and the completion gate credited that as a
  lint run.
- **Eval impact:** none expected on SWE-bench. None of these tools is in the
  SWE catalog, and a SWE run's `cwd` is the workspace root, so
  `get_diagnostics` behaves as before.
- **Measured:** not canaried. Unit tests cover each error path, the failed
  final save, and `get_diagnostics` in and out of the root.

### 7.0.46 — the completion gate gives no credit for checks that never ran (2026-11)

PATCH: no mechanism in the scaffold descriptor is added, removed or
re-defaulted. Comparable with 7.0.45, noting the patch.

- **What changed** (#471, #473): one predicate, `checkDidNotRun`, decides
  whether a test or lint call actually ran, for `run_tests`, every
  `run_command` branch and the action reprompt's clean-verify check. A
  background start, a refused command, a timeout, a redirected ESLint call,
  "no test runner" and a pytest collection crash no longer earn credit. A
  collection crash keeps the test demand and the gate's note names the
  error as environmental; "no test runner" waives the test demands without
  counting as verification for the ratchet. The syntax gate marks clean only
  the files a check parsed. `verification_run` decisions gain `didNotRun`.
- **Eval impact:** in the recorded Lite-300 seed-11 runs the gate's input
  changes in e4b 33, nemotron-3.5-bolt 32, ministral 6 and qwen3-coder 1
  runs. Expect more `needsTestRun` findings and more runs ending
  `incomplete` after the gate retries run out, mostly on tasks whose
  environment cannot collect tests.
- **Measured:** targeted SWE canary on those tasks, 2 seeds × 2 models
  (130 runs per arm, main b202d52f vs b064bb0b). Resolve 27 = 27 with the
  same tasks in every pair; 127/130 final patches identical; `needsTestRun`
  findings 3→24, gate firings 6→29 (4→12 runs), ratchet reverts 1 = 1,
  `incomplete` 1→11, tool calls +3%.

### 7.0.45 — a scratch file only other scratch files refer to is moved; SWE timeouts get cleanup (2026-11)

PATCH: no mechanism in the scaffold descriptor is added, removed or
re-defaulted. Comparable with 7.0.44, noting the patch.

- **What changed** (#511): `selectScratchFiles` counts a reference only
  from a file that stays. The set to move is a fixpoint: start with every
  candidate that passes the name rules, drop any that a file outside the set
  refers to, repeat. `repro.py` importing `repro_settings.py` used to keep
  the helper while `repro.py` was moved. A candidate kept for another reason
  (the user named it, or its root prefix is the project's own) and every
  edited file still count. Separately, a new loop option
  `scratchCleanupOnAbort` runs cleanup on an aborted run, on both ways an
  abort ends the loop; the SWE harness sets it, since its only abort is the
  per-task timer. A user's Stop still skips cleanup.
- **Eval impact:** patches only, and few: the fixpoint would have fired in
  8 of about 2,090 Lite-300 runs (11 files, 8 of them gemma4:26b). The
  harness change reaches every `harness-timeout` run with scratch files:
  gemma4:31b had 7, carrying 24 leaked files. SWE-bench does not run root
  scripts, so resolve rates should not move.
- **Measured:** not canaried (too few firings). Unit tests: the helper
  import, the three-file django-16910 chain, a cycle, and the abort paths.

### 7.0.44 — Ollama's XML tool-call errors and prose tool names are re-asked (2026-11)

PATCH: no mechanism in the scaffold descriptor is added, removed or
re-defaulted. Comparable with 7.0.43, noting the patch.

- **What changed** (#501): the turn re-ask after Ollama rejects a tool call
  (`MAX_TOOL_CALL_PARSE_RETRIES`, 2) now also matches the XML tool-call
  parser's errors: `XML syntax error on line N: …` and `expected element type
<function> but have <parameter>`. Their nudge says to close each
  `<parameter>` before its `<function>` and to finish the call, without the
  JSON escaping advice. `tool '…' not found` is matched up to its last
  `' not found`, so a "name" that is prose (an apostrophe, over 100
  characters) is re-asked too; it is quoted cut to 80 characters, and the
  nudge says text went where the tool name belongs. The HTTP 500 form in
  `ollamaBackend.ts` accepts the same names.
- **Eval impact:** Lite-300, seed 11: 7 runs ended on XML parse errors
  (qwen3-coder 3, nemotron-3.5-lightning 4; 3 with no patch) and 3
  ministral-3 runs on a prose tool name. Each now gets up to two re-asks.
- **Measured:** not canaried: about 1 run in 125 fires it, too few for a
  canary to see. Covered by unit tests on the literal messages.

### 7.0.43 — git history search is bounded and says why it found nothing (2026-11)

PATCH: no mechanism in the scaffold descriptor is added, removed or
re-defaulted. Comparable with 7.0.42, noting the patch.

Lite-300 rows from bundle `f40406dd` record 7.0.27. That bundle carried
this change on top of #488-#491 (7.0.39-7.0.42 here) before any of them
merged; each was renumbered when it reached main.

- **What changed:** each `git log` that `git_search_history` runs has a 45 s
  timeout, takes the run's abort signal, and runs with `GIT_NO_LAZY_FETCH=1`.
  On a partial clone (the SWE harness clones with `--filter=blob:none`) the
  content search (`-S`) now fails at once and the reply says it is
  unavailable and to use grep, instead of downloading every historical blob.
  A timed-out or failed search is named in a note under the results; when
  every search failed, the tool returns an error rather than "No commits
  found".
- **Eval impact:** only runs that call `git_search_history`. In the run
  index, no model other than qwen3-coder:30b has called it (0 calls in about
  16,000 SWE runs). qwen3-coder called it in its first Lite-300 tasks at
  7.0.26: three content searches on Django ran 11 to 43 minutes each, one
  past the per-task timeout, and that cell was stopped.
- **Measured:** not canaried (the trigger is absent from other models'
  runs). A real-git test on a blobless clone shows the old code fetching the
  history blobs and the new code fetching none.

### 7.0.42 — the system prompt names only offered tools (2026-11)

PATCH: no mechanism in the scaffold descriptor is added, removed or
re-defaulted. Comparable with 7.0.41, noting the patch.

- **What changed** (#485): `buildBaseSystemPrompt` takes `offersTool`. Mentions of a tool the session does not offer are dropped or reworded: without `run_tests`, the prompt says to run the project's tests with `run_command`. The SWE harness passes its exclusion list. With no predicate the prompt is byte-identical, so product sessions are unchanged.
- **Eval impact:** every SWE run, since the prompt changes. In the bundle canary, e4b `run_tests` calls fell 31 -> 0 and runs calling a hidden tool 18 -> 0. Because the red-check gate is armed only by `run_tests` results, it no longer fires on test runs here (main: 15 runs, 29 firings; bundle: 0), and finished-red rose 28% -> 37% (p = 0.038), since the analyzer counts only `run_command` test runs. Finished-red is not comparable with earlier canaries.
- **Measured:** v0.137 bundle canary (main d0604412 + #488-#492). e4b SWE canary, 50 tasks x seeds 11/22/33 vs main: F2P progress 18% -> 19% (8 fixed, 6 broken, p = 0.79), resolve 13% in both arms (3/3), P2P regress 17% in both (14/14). ministral-3 seed 11 vs the release-comparison main cell: resolve 8 -> 9 (2/1). The bundle's five changes are measured together.

### 7.0.41 — a call to a tool the session does not offer is re-asked (2026-11)

PATCH: no mechanism in the scaffold descriptor is added, removed or
re-defaulted. Comparable with 7.0.40, noting the patch.

- **What changed** (#486): when Ollama ends a stream with "tool 'x' not found", the loop adds a `tool-not-offered` nudge and retries instead of ending the run. It shares the tool-call parse-retry limit.
- **Eval impact:** ministral-3 runs that call a hidden tool. In the v0.137 release comparison, 16 of 300 runs ended this way. Bundle canary seed 11: 4 -> 1, and the remaining one is a sentence in the tool-name field, which this does not match.
- **Measured:** v0.137 bundle canary (main d0604412 + #488-#492). e4b SWE canary, 50 tasks x seeds 11/22/33 vs main: F2P progress 18% -> 19% (8 fixed, 6 broken, p = 0.79), resolve 13% in both arms (3/3), P2P regress 17% in both (14/14). ministral-3 seed 11 vs the release-comparison main cell: resolve 8 -> 9 (2/1). The bundle's five changes are measured together.

### 7.0.40 — the SWE harness offers only its catalog (2026-11)

PATCH: no mechanism in the scaffold descriptor is added, removed or
re-defaulted. Comparable with 7.0.39, noting the patch.

- **What changed** (#484): the SWE harness's stable-output and shell-guard wrappers resolve tools only from the run's catalog (`offeredToolFinder`), so `run_tests` and `git_commit` are no longer callable when the catalog removes them. Harness-only; the product is unchanged.
- **Eval impact:** e4b called `run_tests` 70 times in 37 of 300 runs of the #481 canary and ran 4 commits. In the bundle canary #491 already stopped the calls, so this block caught none.
- **Measured:** v0.137 bundle canary (main d0604412 + #488-#492). e4b SWE canary, 50 tasks x seeds 11/22/33 vs main: F2P progress 18% -> 19% (8 fixed, 6 broken, p = 0.79), resolve 13% in both arms (3/3), P2P regress 17% in both (14/14). ministral-3 seed 11 vs the release-comparison main cell: resolve 8 -> 9 (2/1). The bundle's five changes are measured together.

### 7.0.39 — identical tool calls in one response run once (2026-11)

PATCH: no mechanism in the scaffold descriptor is added, removed or
re-defaulted. Comparable with 7.0.38, noting the patch.

- **What changed** (#487): when one response repeats a tool call byte for byte (same name, same JSON arguments), the call runs once and each repeat gets a non-error result naming the call it duplicates. Fence-synthesized writes are exempt.
- **Eval impact:** responses that repeat a call. Recorded: e4b 3 turns in 300 runs; ministral-3 sent one `runtests.py` call 596 times in a turn of django-13158, and pytest-7490 hit 663 refusals in both arms of the release comparison. Did not fire in the canary.
- **Measured:** v0.137 bundle canary (main d0604412 + #488-#492). e4b SWE canary, 50 tasks x seeds 11/22/33 vs main: F2P progress 18% -> 19% (8 fixed, 6 broken, p = 0.79), resolve 13% in both arms (3/3), P2P regress 17% in both (14/14). ministral-3 seed 11 vs the release-comparison main cell: resolve 8 -> 9 (2/1). The bundle's five changes are measured together.

### 7.0.38 — a path carrying its line range or a closing quote is repaired; path cap 80 → 240 (2026-11)

PATCH: no mechanism in the scaffold descriptor is added, removed or
re-defaulted. Comparable with 7.0.37, noting the patch.

- **What changed** (#509): `repairPathArgument` joins the deterministic input
  repairs in `executor/paramRemap.ts`. A `path` is cut at a closing quote mark
  (backtick, straight or curly quote, guillemet). Trailing `start_line` /
  `end_line` assignments move into those parameters when the tool declares
  them; any other trailing text leaves the call for the validator to refuse.
  `validateFilePath`'s length cap goes from 80 to 240 characters
  (`MAX_FILE_PATH_CHARS`); the 60-char segment rule is unchanged.
- **Eval impact:** gemma4:31b, Lite-300 seed 11 (first 137 runs): 25 calls were
  refused as "invalid characters in file path", all in the repaired shapes.
  A 103-char Sphinx test-fixture path was refused 13 times across five models.
- **Measured:** not canaried. Both changes turn a refused call into the call
  the model meant.

### 7.0.37 — `git_search_history` reads `pattern` as `query` (2026-11)

PATCH: no mechanism in the scaffold descriptor is added, removed or
re-defaulted. Comparable with 7.0.36, noting the patch.

- **What changed** (#504): `pattern` joins the parameter-synonym table as a
  name for `query`. It applies only to a tool that declares `query` and not
  `pattern`, and only when `query` is missing, so `grep` and `search_files`
  keep their own `pattern`. The schema the model sees is unchanged; the result
  carries the usual "interpreted as 'query'" note.
- **Eval impact:** qwen3-coder:30b, Lite-300 seed 11: 8 of its 17
  `git_search_history` calls sent `pattern`, and all 8 failed schema
  validation. No other Lite-300 model called `git_search_history`.
- **Measured:** not canaried. It fires about once per 40 qwen3-coder runs,
  and the change only turns a bounced call into the call the model meant.

### 7.0.36 — a sub-agent that did not finish is a failure (2026-11)

PATCH: no mechanism in the scaffold descriptor is added, removed or
re-defaulted. Comparable with the 7.0.x before it, noting the patch.

- **What changed** (#475): `spawn_agent` and `delegate_task` used to report
  success whenever their sub-run's loop returned without throwing. The loop
  also returns normally after a model request times out, at the iteration
  cap (at most 15 for a sub-agent), after a stuck-loop stop, and after it
  catches a policy-hook error. The loop now puts its termination on
  `onOutcome`'s meta, and both tools return an error result for anything
  but a natural finish. The result gives the reason and whatever the sub-run
  produced, so the parent's tool budget, agent memory and tool-chain records
  no longer log a success.
- **Eval impact:** none expected on SWE: in Lite-300, `spawn_agent` was
  called once and `delegate_task` never. Agent-eval cases that use either
  tool can now see an error result where they saw success.

### 7.0.34 — runs that end on an error get their own failure bucket (2026-11)

PATCH: no mechanism in the scaffold descriptor is added, removed or
re-defaulted, and nothing a run does changes. Comparable with 7.0.26, noting
the patch; `terminationBucket` values differ for runs that ended on an error.

- **What changed** (#271): when the loop throws, it records
  `termination: 'error'` and the message (an abort stays `aborted`). The
  failure taxonomy buckets on the message: a tool call the backend could not
  parse, or a tool it was not offered, is `malformed-call`; Ollama's "token
  repeat limit reached" is `loop-stopped`; anything else (an HTTP 502, vLLM's
  "EngineCore encountered an issue", a dropped connection) is the new
  `infra` bucket. These used to fall through to `bad-reasoning`.
  `summarizeModelPerformance` skips `infra` runs, as it skips aborted ones,
  so a server outage no longer counts toward demoting a model.
- **Eval impact:** nemotron3-super's 50-task canary (scaffold 7.0.24): 69 of
  100 runs were `bad-reasoning` that are `infra` now (66 HTTP 502s, 3
  EngineCore errors). Lite-300 runs that ended on an Ollama error move to
  `malformed-call` (XML parse errors) or `loop-stopped` (repeat limit).
- **Measured:** nothing to canary: classification only. Unit tests map every
  `termination` value to a bucket.

### 7.0.26 — a failed edit names the agent's own edit that replaced its text (2026-11)

PATCH: no mechanism in the scaffold descriptor is added, removed or
re-defaulted. Comparable with 7.0.25, noting the patch.

- **What changed** (#481): `edit_file` keeps, per file, the edits it applied
  in the run; `write_file` clears that file's list. When a missed search,
  normalized, is inside an earlier applied edit's search and not inside its
  replace (at least 8 non-space characters), the error names that edit and
  shows what it wrote, or says to re-read if the text has changed since. This
  note takes precedence over "CHANGED since you last read it", and is also on
  the third-failure loose-suggestion error.
- **Eval impact:** runs where the model searches for text it already
  replaced. Replayed over recorded e4b runs, that happens 150–183 times per
  150 runs, in 19–23 runs; on 31b, 2 times in 24 runs.
- **Measured:** e4b SWE canary, 50 tasks × seeds 11/22/33 vs the merge base
  (v0.136.0 code). The note was shown 26 times in 15 runs. Stale-anchor
  failures 173 → 40 (15 pairs lower, 5 higher, sign test p = 0.041); runs
  with 10 or more of them 5 → 0. Failed `edit_file` calls 655 → 495, not
  significant per pair (17 lower, 11 higher, p = 0.34). Resolve 13% in both
  arms (1 fixed, 0 broken), every outcome null. 118 of the 135 pairs where
  the note never fired have identical tool-call sequences.

### 7.0.25 — a failed grep is not a proven absence (2026-11)

PATCH: no mechanism in the scaffold descriptor is added, removed or
re-defaulted. Comparable with 7.0.24, noting the patch.

- **What changed** (#474): `grep` treats only exit 1, or an exit 0 that
  printed nothing, as proof that a pattern is absent; only those are recorded
  in `zeroHitPatterns`. When the follow-up search for a snippet's identifier,
  or the literal retry of an invalid regex, fails or times out, the reply says
  the answer is unknown and quotes the first line of grep's stderr, instead of
  "not in the repository". Matches printed before grep failed carry a
  "[Partial results — grep exited with status 2 (…)]" note.
- **Eval impact:** only searches where grep itself fails. In the #461 and #464
  e4b canaries (600 runs), the identifier search said "not in the repository
  either" 39 times and the literal retry ran 49 times. The recordings don't
  hold grep's exit code, so how many of those were failures can't be counted,
  and no reply in them came from a failed search ("Grep error" and the
  relaxed-search timeout: 0 each).
- **Measured:** not canaried. Unit tests cover each path: the relaxed search
  failing, with and without output; the literal retry timing out, failing,
  and finding nothing cleanly; partial output on the main search.

### 7.0.24 — a timed-out test run is an error, not a result (2026-11)

PATCH: no mechanism in the scaffold descriptor is added, removed or
re-defaulted. Comparable with 7.0.23, noting the patch.

- **What changed:** a `run_tests` call that times out now returns an error
  with its partial output: "The test run did not finish, so this output is
  partial: it is neither a pass nor a fail." The completion gate no longer
  counts it as a test run, and `exit code: -1` classifies as a fail. Shell
  fixes in the same change (#422): commands in the VS Code terminal run one at
  a time instead of interrupting each other; an unknown terminal exit code is
  -1, not 0; the stdin guard applies to Git Bash on Windows, on one line; the
  `2>nul` rewrite leaves heredoc bodies alone; the unittest fallback runs
  `python3` when the probe found only that.
- **Eval impact:** only runs where `run_tests` times out. In 20,477 recorded
  SWE runs that happened 10 times, in 8 runs, all on one task. The terminal
  changes don't reach the evals, which use the hidden shell.
- **Measured:** e4b SWE canary, 50 tasks × seeds 11/22/33 vs the merge base:
  resolve 13% in both arms with no discordant pairs, every metric null; no
  `run_tests` call timed out, so the error path wasn't exercised. A replay from
  a recorded timeout (one context × 10 seeds, 3 turns): the model stopped and
  reported its fix in 8/10 runs with the old result and 10/10 with the error;
  5/10 said it couldn't confirm the fix, against 0/10. The Git Bash path is
  covered by an integration test in a real terminal.

### 7.0.23 — a commit SideCar couldn't check is held for approval (2026-11)

PATCH: no mechanism in the scaffold descriptor is added, removed or
re-defaulted. Comparable with 7.0.22, noting the patch.

- **What changed:** before a commit, SideCar runs git to see what the commit
  would hold. When one of those git calls failed or timed out inside the
  repository, the review returned no concerns and the commit went ahead
  unchecked. It now holds the commit for approval, saying the check couldn't
  run, and keeps any concern found before the failure. Outside a repository it
  still returns nothing, leaving the commit to fail by itself.
- **Eval impact:** none expected. SWE and agent-eval runs don't commit.
- **Measured:** no eval. Unit test: a damaged index inside a repository now
  holds the commit, and a force-add concern found before the failure is kept.

### 7.0.22 — scratch cleanup moves only scratch this run made (2026-11)

PATCH: no mechanism in the scaffold descriptor is added, removed or
re-defaulted. Comparable with 7.0.21, noting the patch.

- **What changed:** `scaffolding.scratchCleanup` moves a file only if it is
  new on disk and this run made it: a `write_file` or `edit_file` outcome
  names it, or one of the run's `run_command` commands contains its name. The
  name rules are narrower: script extensions only; `repro`, `reproduce`,
  `scratch` and `test_(repro|issue|fix|bug)` anywhere; `verify`, `debug`,
  `check`, `compare` and `test` only in the workspace root, and only where the
  root has no such file already; never under a test directory. The bare
  root-script rule is gone (#418).
- **Eval impact:** a scratch test file written under a test directory now
  stays in the patch.
- **Measured:** gemma4:31b SWE canary on the 24 #387 tasks, seed 11, vs main.
  Cleanup fired in 15/24 runs on main and 13/24 here. Patches carrying
  scratch 0/24 → 3/24, exactly the three test-directory files now kept
  (pre-registered: up to 5/24). Resolve 10 vs 11, one discordant pair that
  split at volatile tool output; 19/24 patches byte-identical.

### 7.0.21 — a link whose target doesn't exist is judged by that target (2026-11)

PATCH: no mechanism in the scaffold descriptor is added, removed or
re-defaulted. Comparable with 7.0.20, noting the patch.

- **What changed:** the check that keeps file tools inside the workspace
  follows links to where they really lead. A link whose target doesn't exist
  couldn't be followed, so it was judged as a new file at the link's own
  path. It is now judged by the path it points to, and a chain of links that
  never ends is refused.
- **Eval impact:** none expected. SWE and agent-eval tasks contain no such
  links.
- **Measured:** no eval. Unit tests: a broken link out of the workspace is
  refused, one pointing inside resolves to its target, and (where links can
  be created) a write through a file link to a missing file outside is
  refused.

### 7.0.20 — Ollama's thinking switch reaches Ollama; the per-model list is removed (2026-11)

PATCH: no mechanism in the scaffold descriptor is added, removed or
re-defaulted. Comparable with 7.0.19, noting the patch.

- **What changed:** Ollama chat requests put `think: false` inside `options`,
  which Ollama doesn't read, so neither `sidecar.ollama.disableThinking` nor
  the problematic-thinking model list (qwen3 8B/14B/32B, GLM-4.7-Flash,
  Laguna XS.2) ever turned thinking off on the chat path (#469). `think` is now
  a top-level field, sent only when the user turns thinking off, from the
  setting or the new chat header switch. The list is removed: it had no
  measurement behind it, and it never took effect.
- **Eval impact:** the default eval models send the same requests. The eval
  backend's one-shot `complete()`, used by the prompt eval and the retrieval
  judge, always asked for thinking off the same broken way; it now gets it, so
  those numbers can move for thinking models. Baseline provenance now records
  thinking on for the formerly listed models.
- **Measured:** no eval. Pre-registered live check: one request each way to a
  formerly listed model, confirming Ollama returns `message.thinking` without
  `think` and none with top-level `think: false`.

### 7.0.19 — image prompts run with their text; autonomy answers only approvals (2026-11)

PATCH: no mechanism is added, removed or re-defaulted. Comparable with 7.0.18,
noting the patch.

- **What changed:** A prompt with images ran with empty text, so retrieval,
  skill matching and message framing saw nothing; it now runs with its text,
  and keeps its images on regenerate and Reconnect (#419). Switching to
  autonomous mode answers "Allow" only on cards that offer it. Clarifying
  questions, checkpoints, diff previews and irrecoverable-operation reconfirms
  stay pending, where before each got "Allow" as its answer.
- **Measured:** no eval. The evals send no images and never switch modes during
  a run.

### 7.0.18 — graph-expanded retrieval hits use 1-based lines (2026-11)

PATCH: no mechanism is added, removed or re-defaulted. Comparable with 7.0.17,
noting the patch.

- **What changed:** Graph-expanded caller and callee hits, in system-prompt
  retrieval and `project_knowledge_search`, used the analyzers' 0-based rows as
  1-based: each body started a line early and lost its last line, and a call on
  a function's last line was never attributed (#426). The summarizer's timeout,
  and Stop, now cancel its request. The fallback workspace context (used while
  the index is not ready) is passed verbatim: a section filter that never
  filtered, and joined the line before every `### ` heading, is removed.
- **Measured:** no eval. Neither eval harness attaches a symbol graph to the
  tool runtime or calls `injectSystemContext`, so no eval reaches this code.

### 7.0.17 — integration tool results (2026-11)

PATCH: no mechanism is added, removed or re-defaulted. Comparable with 7.0.16,
noting the patch.

- **What changed:** `mutation_test` in a shadow workspace or fork runs its tests
  there; it ran them on the main tree, so every mutant survived. GitHub check
  runs and PR review comments are read past the first page of 100. The
  dependency check asks OSV about the version an npm lockfile installed, not
  the floor of the range. Custom tools get the Windows system variables they
  need to start (#427).
- **Measured:** no eval. The SWE and agent evals use none of these tools.

### 7.0.16 — auto-fix reads which files a call changed (2026-11)

PATCH: no mechanism is added, removed or re-defaulted. Comparable with 7.0.15,
noting the patch.

- **What changed:** The auto-fix pass took the files to diagnose from
  `write_file` and `edit_file` calls by name and input path. It now reads each
  call's outcome (ADR-008), as the stub check and circular-rewrite guard do: a
  refused or no-op edit no longer spends an auto-fix retry, an aliased
  `str_replace` is checked, and a deleted file is skipped.
- **Measured:** no eval. Auto-fix (`sidecar.autoFixOnFailure`) is off by
  default, and only the ablation arms turn it on; compare ablation runs either
  side of this version on the autoFix arm by commit.

### 7.0.15 — inferred edits keep line endings and bracket balance (2026-11)

PATCH: no mechanism is added, removed or re-defaulted. Comparable with 7.0.14,
noting the patch.

- **What changed:** When `edit_file` infers the region to replace (#163), the
  region in a CRLF file no longer ends in the last line's `\r`, which left a
  bare LF (ML-34). The not-found path now applies the delimiter-balance check
  the missing-search path already did; for a file with no grammar, such as
  HTML, it is the only structural guard (ML-46). Region scoring is one sliding
  pass instead of a rescan of every window, with identical results: a 730-line
  replace on a 3,824-line file went from 46.7 s to 9 ms (ML-33).
- **Measured:** no eval. Inferred writes to CRLF and no-grammar files are rare,
  and ML-33 changes only running time; 3,000 random snippets from 1,160 repo
  files gave identical output under the old and new scoring.

### 7.0.14 — edit_file failures are described more accurately (2026-11)

PATCH: no mechanism is added, removed or re-defaulted. Comparable with 7.0.13,
noting the patch.

- **What changed:** The stub check reads only calls that changed a file (from
  the call's outcome, ADR-008), and skips a placeholder restated from that
  edit's `search` (#161 ML-08). A multi-line `within` written with LF resolves
  in a CRLF file (ML-31). A search that occurs only above its `within` is
  reported as such, with the lines, instead of "search string not found"
  (ML-74).
- **Measured:** e4b SWE canary, 50 tasks × seeds 11/22/33, against 7.0.2
  (`4fff5877`). Resolve 20/150 in both arms, with no discordant pair; stub
  reprompts 5 → 0. Of four P2P differences, three trace to volatile tool output
  (test timing, memory addresses). The fourth, sphinx-7686 seed 22, came from a
  stale-read change that was taken out; re-run without it, the task matched the
  base event for event. ML-07, in earlier versions of this change, cost 2
  resolves and 7 repeat P2P regressions on two canaries and was taken out
  first.

### 7.0.13 — DuckDB and Postgres schema tools read real rows (2026-11)

PATCH: no mechanism is added, removed or re-defaulted. Comparable with 7.0.12,
noting the patch.

- **What changed:** On DuckDB, `db_query`, `db_list_tables` and
  `db_describe_table` read the driver's rows as objects, but it returns arrays:
  column names and values did not line up, and table and column names came back
  undefined. Primary keys are now detected. Row counts use the table's schema on
  DuckDB and Postgres; Postgres looked in a schema named after the database.
- **Measured:** no eval; the database tools are offered only when database
  profiles are configured, and no eval configures one.

### 7.0.12 — switch_backend no longer offers Kickstand (2026-11)

PATCH: no mechanism is added, removed or re-defaulted. Comparable with 7.0.11,
noting the patch.

- **What changed:** `switch_backend`'s description, `profile` enum and enum
  description drop the unreleased Kickstand profile.
- **Measured:** no eval; the evals send `switch_backend` as a one-sentence stub,
  which is unchanged.

### 7.0.11 — Anthropic cache tokens count toward the context estimate (2026-11)

PATCH: no mechanism is added, removed or re-defaulted. Comparable with 7.0.10,
noting the patch.

- **What changed:** Compression anchors on the last turn's input tokens.
  Anthropic's `inputTokens` leaves out the cached prefix, so with prompt caching
  a long chat never compressed. The anchor now adds `cacheCreationInputTokens`
  and `cacheReadInputTokens`, which other backends report as 0. A pinned
  `sidecar.ollama.numCtx` / `SIDECAR_OLLAMA_NUM_CTX` also sets the context
  budget.
- **Measured:** no eval; the eval harness runs on Ollama, which reports no cache
  tokens, and no eval script pins `SIDECAR_OLLAMA_NUM_CTX`.

### 7.0.10 — db_execute reports the rows a write changed (2026-11)

PATCH: no mechanism is added, removed or re-defaulted. Comparable with 7.0.9,
noting the patch.

- **What changed:** `db_execute` reported "Rows affected" from the rows
  returned, and asked for none, so every write read as 0 and a model could send
  an INSERT again. The count now comes from the driver, or reads `unknown`, and
  `RETURNING` rows render. In Audit Mode the result says the statement did not
  run, and the tool description says it is not executed there.
- **Measured:** no eval; the database tools are offered only when database
  profiles are configured, and no eval configures one.

### 7.0.9 — review mode queues delete_file (2026-11)

PATCH: no mechanism is added, removed or re-defaulted. Comparable with 7.0.8,
noting the patch.

- **What changed:** In review mode `delete_file` is queued for review like a
  write, with no prompt, and until it is accepted reads and searches treat the
  file as gone.
- **Measured:** no eval; review mode is not used in the evals.

### 7.0.8 — mutation_test and db_migrate_up follow the command rules (2026-11)

PATCH: no mechanism is added, removed or re-defaulted. Comparable with 7.0.7,
noting the patch.

- **What changed:** `mutation_test`'s `test_command` and `db_migrate_up`'s
  custom command get the checks `run_command` gets (deny and ask rules,
  destructive-command and install confirmation), and the file `mutation_test`
  mutates gets `write_file`'s path checks.
- **Measured:** no eval; neither tool is used in the SWE or agent evals.

### 7.0.7 — untrusted-content markers stay intact (2026-11)

PATCH: no mechanism is added, removed or re-defaulted. Comparable with 7.0.6,
noting the patch.

- **What changed:** Marker text inside untrusted content is made inert, so a
  marked block runs to its end and already-marked-looking text is still checked.
- **Measured:** no eval; the eval repos contain no marker text.

### 7.0.6 — git_diff leaves credential files out (2026-11)

PATCH: no mechanism is added, removed or re-defaulted. Comparable with 7.0.5,
noting the patch.

- **What changed:** `git_diff` names a changed credential file without showing
  its lines, as `grep` and `read_file` already do.
- **Measured:** no eval; SWE-bench repos have no such files.

### 7.0.5 — install approval reads each package manager's flags (2026-11)

PATCH: no mechanism is added, removed or re-defaulted. Comparable with 7.0.4,
noting the patch.

- **What changed:** The install approval parses flags per package manager, so a
  short flag that takes a value for one tool no longer hides the package after
  it, and versioned `pip3.11 install` is recognized.
- **Measured:** no eval; it changes only which installs are asked about, and the
  evals auto-approve.

### 7.0.4 — type-to-confirm covers more destructive commands (2026-11)

PATCH: no mechanism is added, removed or re-defaulted. Comparable with 7.0.3,
noting the patch.

- **What changed:** The destructive-command confirmation recognizes Windows and
  PowerShell recursive deletes, `find -delete` under a path, whole-tree `git
checkout`/`git restore`, and more `rm -rf` and force-push spellings, including
  inside `bash -c`. A plain `rm -f file` no longer asks as if recursive.
- **Measured:** no eval; the evals auto-approve, so the confirmation never shows
  there.

### 7.0.3 — every tool call gets its own id within a chat (2026-11)

PATCH: no mechanism is added, removed or re-defaulted; the checks that read
tool outcomes now read the right ones. Comparable with 7.0.2, noting the patch,
except for reprompt and ratchet counts (see Measured).

- **What changed:** native Ollama numbered its tool calls from `ollama_tc_0` on
  every request, and the text-form parsers did the same with `text_tc_N` and
  `stream_tc_N`. `state.toolOutcomes` (7.0.0, ADR-008) is keyed by that id, so a
  call that recorded no outcome inherited the entry an earlier call left: a
  `read_file` after an edit counted as a file change. A repeated id is now
  renamed `<id>-2`, `-3` and so on, seeded from the ids already in the chat
  (#417).
- **Measured:** e4b SWE canary, 50 tasks × seeds 11/22/33, against 7.0.2.
  Non-file calls reading a stale "mutated" outcome fell from 437 (in 135 of 150
  runs) to 0. Outcomes equal: F2P progress 20% vs 19% (0 fixed, 2 broke,
  p = 0.50), resolve 20 vs 19, P2P regressions 3 fixed and 3 broke. Injected
  reprompts fell from 163 to 136 and ratchet armings from 19 to 9, so those
  counts from 7.0.0–7.0.2 runs include the phantom changes.

### 7.0.2 — edit_file refuses fewer edits that were fine (2026-11)

PATCH: tuning within `edit_file`'s definition guards; no mechanism is added,
removed or re-defaulted. Comparable with 7.0.1, noting the patch.

- **What changed:** the dropped-definition guard reads a definition line that
  gains a return type or a nested decorator call as still present, and no
  longer reads prose that starts with a keyword as a definition (#162 ML-42).
  An empty `replace` over a definition's whole block, or a lone decorator,
  applies (ML-43). The shadow-definition guard runs on Python and JS/TS files
  only and skips lines inside a Python triple-quoted string (ML-44); a
  reassignment that reads its own prior value is allowed, and when the added
  line comes last the refusal names the earlier line as the dead one (ML-70).
- **Measured:** bundled with 7.0.1 in the same SWE canary (see 7.0.1):
  outcomes equal. These guards fired rarely in it: "drops the line" refusals
  13 vs 9, shadow-definition refusals 2 vs 2, over 150 runs per arm.

### 7.0.1 — escalate only a repeated call; decline a wrong inferred write (2026-11)

PATCH: tuning within `edit_file` and the tool-error suffix; no mechanism is
added, removed or re-defaulted. Comparable with 7.0.0, noting the patch.

- **What changed:** the "N consecutive … rejected for the same reason" streak
  keys on a hash of the call's arguments, so only a resubmitted identical call
  escalates (#161 ML-72). When `search` is not found, the inferred APPLY tier
  declines, and the suggest tier quotes the region instead, when the region
  stops short of `replace`, sits at a different indentation, or lacks the
  literal `\n` escapes of a one-line `replace` (#163 ML-20). An applied
  inferred edit records tier `inferred` and the syntax guard's verdict in
  `edit_outcome` (ML-71).
- **Measured:** SWE canary, gemma4:e4b, 50 tasks × seeds 11/22/33, against a
  7.0.0 control, bundled with 7.0.2. F2P progress 20% = 20%, resolve 13% =
  13%, P2P regress 20% vs 18%. Localize 59% vs 55% (0 fixed, 6 broke,
  p = 0.031): three pairs diverge on volatile tool output, three on this
  change dropping a false "2nd consecutive" suffix; none changed F2P.
  Escalation suffixes after a call with different arguments went from 217
  to 0. The inferred APPLY tier was reached once in 300 runs (django-15902 seed
  22): the control wrote the misindented, duplicated line, and 7.0.1 declined
  it. `tier: inferred` was not exercised.

### 7.0.0 — structured tool outcomes (2026-11)

MAJOR: the triggers of the completion gate, the action reprompt and the
regression guard change. Not directly comparable with 6.0.x.

- **What changed:** `write_file`, `edit_file` and `delete_file` report what
  each call did to the workspace — `mutated`, `noop` or `failed`, plus
  `staged` for audit-buffer and review-store writes — and every check that
  asks "did this call change a file?" reads that report instead of matching
  the result's wording (#367,
  [ADR-008](adr/008-structured-tool-outcomes.md)). An inferred edit counts as
  a change everywhere; a failed or no-op edit no longer runs a `post-write`
  regression guard; a queued review-mode edit counts as a change everywhere;
  an aliased call (`str_replace`, `create_file`, `rm`) is treated as the tool
  it runs as; an identical rewrite is a `noop`.
- **Measured:** agent eval ×3 against a 6.0.2 control on the same base.
  gemma4:31b 241 vs 240/243. ministral-3 ran twice: 214 vs 222/243, then,
  with the arms in the opposite order, 218 vs 219/243. No case dropped in
  both runs; each run's leads (−2 per case) were different cases, and the
  first run's four traced to sampling (identical prompts, catalog and first
  gate nudge in both arms). The A/B ran before 6.0.3 merged; 7.0.0 includes
  it, and the two were not measured together.

### 6.0.3 — a missing checker is a final answer (2026-11)

PATCH: tool-result wording within existing tools (run_command, run_tests); no
mechanism is added, removed or re-defaulted. Comparable with 6.0.2, noting the
patch.

- **What changed:** when a checker (`tsc`, `eslint`, `jest`, `ts-node`, `mypy`
  and similar) can't run because it isn't installed — npm's placeholder `tsc`,
  npx fetching a checker the project doesn't have, the shell not finding it —
  run_command's result says that is final: don't create a project, install a
  toolchain or write config to make it run; use `get_diagnostics` and say the
  change is unverified beyond it. run_tests recommends `npx tsc --noEmit` only
  where TypeScript is installed, and its no-runner answers now forbid building
  a runner (a test script, framework config, a framework install) rather than
  writing a test file (#279).
- **Measured:** agent eval ×3, ministral-3 and gemma4:31b against a 6.0.2
  control. The full suite is equal on the cases both share (ministral 218/243
  both, gemma 238 vs 240/243). On the new `no-toolchain-bootstrap` case, re-run
  per trial with no global toolchain and an empty npm cache, all 12 runs pass
  and none installs anything; in the two gemma runs per arm that tried
  `npx ts-node`, 6.0.2 retried with ts-node and tsx (4 `run_command` calls
  each), 6.0.3 got the note and stopped after one. `toolchain-setup-on-request`
  passes 3/3 in every arm.

### 6.0.2 — web-tree-sitter 0.25 (2026-11)

PATCH: no mechanism is added, removed or re-defaulted; the parser runtime under
the existing ones changes. Comparable with 6.0.1, noting the patch.

- **What changed:** web-tree-sitter 0.24.7 → 0.25.10. The edit-time syntax
  check, the symbol graph and the tools built on it parse with the new
  runtime. The Dart grammar (language ABI 15, which 0.24 could not load) now
  loads, so Dart symbols come from tree-sitter instead of the regex fallback.
  Dart is still not syntax-checked (the grammar misparses 33 of 226 files from
  six published packages), and bash is still disabled (its scanner throws on
  0.25 too) (#400).
- **Measured:** not A/B'd. The parsing, syntax-check and symbol-indexer suites
  pass unchanged on 0.25, and so does the integration suite (from source).
  Three installed-VSIX smoke runs load 18 grammars (Dart included) and build
  the same 7,824-symbol graph each time, with no event-loop stalls.

### 6.0.1 — cmd-style `nul` redirects in Git Bash (2026-11)

PATCH: input handling of an existing tool (run_command); no mechanism is added,
removed or re-defaulted. Comparable with 6.0.0 except on Windows runs where a
model writes a `nul` redirect.

- **What changed:** models write cmd's `2>nul` out of habit. In Git Bash, which
  run_command uses on Windows, `nul` is not the null device: bash creates a
  real file named `nul`, which Explorer and `git clean` cannot delete. When the
  shell is a POSIX shell on Windows, unquoted redirect targets of `nul`
  (`>nul`, `2>nul`, `>>nul`, `&>nul`, `<nul`, any case) now go to `/dev/null`.
  Quoted text, `null`, `nul.txt` and heredoc delimiters are unchanged. The SWE
  harness also deletes any path `git clean` reports it could not remove before
  retrying, so a leftover file can't stop later tasks (#395).
- **Measured:** not A/B'd; behavior changes only when a model writes a `nul`
  redirect. One of 57 runs did in the nemotron-3-super run that found it.

### 6.0.0 — scratch cleanup, on by default (2026-11)

MAJOR: a mechanism is added to the default scaffold, as
`sidecar.scaffolding.scratchCleanup` (default on). Results from 5.x are not
directly comparable on patch contents; turning the setting off reproduces 5.1.21.

- **What changed:** models that reproduce a bug before fixing it leave
  `reproduce_issue.py`, `verify_fix.py` and the like behind, mostly written
  through the shell. The loop records the untracked files at run start; at the
  end of a run that wasn't stopped, each file the run created that has a
  scratch name (or is a script in the workspace root) and that no other file in
  the change refers to moves to `.sidecar/scratchpad/<run id>/`. That folder
  carries its own `.gitignore`, so the moved files stay out of git status and
  the SWE patch. A file the user's message names is kept, as is an
  ordinary-named new file in a test directory. Without git, only files
  write_file created are known. Off in audit mode. In the SWE eval it is on in
  `scaffold-on` and off in `scaffold-off`; `SIDECAR_SWE_SCRATCH_CLEANUP=1` or
  `=0` forces it in every arm. A run that hits the per-task timeout is aborted,
  so it is not cleaned up.
- **Measured (2026-11-01):** gemma4:31b SWE A/B, 24 canary tasks whose archived
  31b patches most often carried scratch, seed 11, same commit, setting off vs
  on. Patches carrying scratch files 15/24 → 2/24 (13 pairs lost it, 0 gained
  it; exact McNemar p ≈ 0.0002); scratch files in patches 23 → 5; new files
  that are not scratch 6 → 6; median patch 2,044 → 1,151 bytes. Resolved 11 vs
  11, the same tasks. Both leftovers were per-task timeouts. 31b agent eval
  with the setting on: 240/243 trials against 239/243 at release 0.134.0; the
  one failing case (`large-file-vague-semantics`, 0/3) was 0–1/3 at the last
  four releases, and the one cleanup it made (a `test_version.ts` the agent
  wrote) was in a case that passed 3/3.

### 5.1.21 — run_tests reads a test target sent under another name (2026-10)

PATCH: input handling of an existing tool; no mechanism is added, removed or
re-defaulted. 5.1.20 is #385.

- **What changed:** in 14,947 archived trajectories, `run_tests` was called
  with the target as `path` 506 times against 114 as `file`; about 750 calls
  in 344 runs sent the target under a key the tool doesn't declare, which it
  dropped silently and ran the whole suite (40 of those ran over 2 minutes).
  `path`, `test_file`, `test_path`, `module`, `test_module`, `label` and
  `test_label` are now read as `file`, with a note in the result; any other
  unknown key is named as ignored; a call with no `command`, no `file` and only
  unknown keys throws, so it is an error rather than a suite run the completion
  gate would count. The gate resolves the target the same way (#386).
- **Measured:** e4b SWE canary, main `74bf3743` vs this change, 50 tasks ×
  3 seeds: NULL on every outcome, with no discordant pair on the primary or
  on resolve (F2P progress 18% → 18%, resolve 11% → 11%, P2P regressions
  23% → 23%). A target sent under another name was read in 6 runs and in
  none of the base arm's; nothing was ignored or refused. In one pair the
  base run sent `label` five times, ran the whole Django suite each time and
  hit the 600 s task timeout; this arm ran the named tests and finished in
  158 s.

### 5.1.20 — a search-only run_command spends grep's budget (2026-10)

PATCH: calls are re-keyed to an existing budget; no mechanism is added and no
budget size changes.

- **What changed:** a `run_command` whose every `&&`, `||`, `;` or `|` segment
  is a read-only search (`grep`, `rg`, `find`, `ls`, `cat`, `head`, `tail`,
  `wc`, `sed -n`, ...) or a `cd`, with no redirect, `tee`, `find -exec/-delete`
  or `sed -i`, now counts against `grep`'s budget instead of `run_command`'s.
  Its refusal says the call counted as a search. Cycle detection's refused-repeat
  pass keys calls the same way.
- **Why (#311):** on gemma4:31b, 21% of SWE runs spent the whole `run_command`
  budget, about half of it on searches, and 16% of runs ended with the last
  edit never tested. Of 2,538 archived 31b `run_command` calls, 30% are
  search-only.
- **Measured:** gemma4:31b SWE A/B against main `74bf3743` on a targeted
  subset (16 tasks at seed 11, plus the 7 that always exhaust at seed 22):
  NULL on resolve (12/23 in both arms, discordant pairs 1–1). Refusals moved
  from run_command (42 → 12) to grep (0 → 28); sampled refused commands
  that would have run code went 9 → 2. No timeouts in either arm, no harm.

### 5.1.19 — repeated budget refusals escalate, and refused repeats stop (2026-10)

PATCH: the text of an existing refusal and a pass inside existing cycle
detection; no mechanism is added, removed or re-defaulted.

- **What changed:** of 351 archived canary runs that hit a tool budget, 274
  (78%) called the refused tool again, about 5 refusals each. From the second
  refusal of a tool on, the message now says the call didn't run and further
  calls will be refused the same way, and names offered tools with budget left
  that can stand in for it (or says to give a final answer). In cycle
  detection, a turn whose every call goes to a spent budget, after one of those
  tools was refused 3 times, gets the #222 one-time nudge if no edit has
  landed, and otherwise stops the run.
- **Measured:** bundle canary with #358, #378 and #379 against main
  `cec4ce23`: agent eval ministral-3 215/243 in both arms, gemma4:e4b
  233 → 236; e4b SWE canary, 50 tasks × 3 seeds, NULL on the primary (F2P
  progress 19% → 19%, resolve 12% → 12%), runs ending on the cap 3% → 1%. Two
  runs first diverged at this change. The canary disables cycle detection, so
  it measures only the message. gemma4:31b agent eval, main `71570fae` vs this
  branch, 3 trials: 240/243 in both arms, no case changed; no budget refusal
  repeated in either arm.

### 5.1.18 — an inferred edit marks its file as written since the last read (2026-10)

PATCH: what an existing guard recognizes; no mechanism is added, removed or
re-defaulted.

- **What changed:** the stale-read guard marked a file as written since its
  last read only when the result said `File edited:` or `File written:`. An
  inferred edit reports "Applied inferred edit to …" instead, so after one
  landed the guard still treated the model's earlier read as current. It now
  recognizes the inferred-edit summary too.
- **Measured:** bundle canary with #358, #350 and #378 against main
  `cec4ce23`. Agent eval: ministral-3 215/243 in both arms, gemma4:e4b
  233 → 236. e4b SWE canary, 50 tasks × 3 seeds: NULL on the primary (F2P
  progress 19% → 19%, resolve 12% → 12%). One inferred edit occurred, in both
  arms, and no run first diverged at this change.

### 5.1.17 — a "No change needed" edit is not a file mutation (2026-10)

PATCH: what an existing counter counts; no mechanism is added, removed or
re-defaulted.

- **What changed:** the loop counted every `edit_file`, `write_file` or
  `delete_file` result that wasn't an error as a file mutation. "No change
  needed" (search equal to replace, or the file already holding the content)
  isn't an error, so a run that had changed nothing switched off the action
  reprompt's "already done?" escape and the read-only cycle nudge as if it had
  changed a file. It no longer counts, alone or after a tolerance note.
- **Measured:** bundle canary with #358, #350 and #379 against main
  `cec4ce23`. Agent eval: ministral-3 215/243 in both arms, gemma4:e4b
  233 → 236. e4b SWE canary, 50 tasks × 3 seeds: NULL on the primary (F2P
  progress 19% → 19%, resolve 12% → 12%). "No change needed" results came up
  5–10 times per cell, but no run first diverged at this change.

### 5.1.16 — a command that did not run is a tool error (2026-10)

PATCH: the error flag and text of an existing tool's result; no mechanism is
added, removed or re-defaulted.

- **What changed:** `run_command` and `run_tests` returned "command not found"
  (exit 127) as an ordinary result ending in `(exit code: 127)`, so the model
  was told the call succeeded; the shell's own failures came back as
  `Command failed: …` the same way. Exit 127 (not found), 126 (not executable)
  and 9009 (cmd.exe: not recognized), and a failed shell, are now tool errors
  carrying the shell's message, the exit code and a note naming the program —
  for Python: try `py` or `python3`, or the project's virtualenv. Every other
  non-zero exit (failing tests, grep with no match) is unchanged.
- **Measured:** bundle canary with #350, #378 and #379 against main
  `cec4ce23`. Agent eval: ministral-3 215/243 in both arms, gemma4:e4b
  233 → 236. e4b SWE canary, 50 tasks × 3 seeds: NULL on the primary (F2P
  progress 19% → 19%, resolve 12% → 12%). The note fired in 5 results and
  2 runs first diverged at it, neither changing outcome. On one Windows
  workstation without Python in Git Bash the case was 56 results across 28
  SWE runs, every one `isError: false` before this change.

### 5.1.15 — the eol match note names the search's own line ending (2026-10)

PATCH: the text of an existing note; no mechanism is added, removed or
re-defaulted.

- **What changed:** after an edit matched only by ignoring line endings, the
  note told the model which line ending its search used. It read that from
  the replacement after the replacement had been converted to the file's line
  ending, so an LF search on a CRLF file was told "your search used CRLF line
  endings", which describes no difference at all. Of 3,909 eol-tier notes
  recorded, 3,794 were wrong this way. The note now names the search's own
  line ending, and the trailing-space note also says when a multi-line
  search's line endings differed.
- **Measured:** e4b SWE canary, 50 tasks × 3 seeds against main `dde0c504`:
  NULL on the primary (F2P progress 20% → 19%, resolve 13% → 12%, McNemar
  p = 0.50). The note changes text the model sees in many edits: 82 of 150
  runs first diverge at it. Both lost resolves were seaborn-3010 (seeds 11 and
  22). On 10 further seeds that task resolved 10/10 in both arms, so the
  losses were how those seeds played out.

### 5.1.14 — the commit check asks about ignored files themselves (2026-10)

PATCH: two more conditions on the 5.1.9 commit approval; no mechanism is
added, removed or re-defaulted.

- **What changed:** 5.1.9 asked about _copies_ of ignored files, but not about
  a commit holding a path `.gitignore` itself matches. `git add` refuses such a
  path unless forced, so these were staged with `git add -f` or were tracked
  before the rule existed (git keeps tracking them). The check now runs
  `git check-ignore --no-index` over everything the commit would hold and asks
  about either kind, and asks about a command that force-adds, whose files are
  not staged yet when it looks.
- **Measured:** not run through an eval; no eval case commits ignored files.
  An ordinary source change passes every check.
- **Number:** 5.1.11 was held for this change while it was open; it merged
  after 5.1.13, so 5.1.11 is skipped.

### 5.1.13 — gate nudges don't reset the reprompt's window (2026-10)

PATCH: a narrower trigger on an existing mechanism; nothing is added, removed
or re-defaulted.

- **What changed:** the action reprompt is skipped when a change has landed,
  or a read request was answered, since the user's message. It took any
  user-role text not starting with `[` as the user's message, so each
  completion-gate nudge restarted the window and a finished run was
  re-prompted for not calling tools. A text-only user message now counts only
  when its text is part of the request or a steer. No-file-write no longer
  asks for a file the run deleted.
- **Measured (bundle night, with #350):** agent eval reprompt firings 45→13
  on gemma4:e4b and 52→25 on ministral-3, pass rate 235→233 and 214→222 of 243. e4b SWE canary, 150 pairs: firings 88→35, F2P 20%→20%, resolve
  13%→13%, no task changed.

### 5.1.12 — git_push goes where its approval says (2026-10)

PATCH: a new optional parameter and a description change on an existing tool;
no mechanism is added, removed or re-defaulted.

- **What changed:** `git_push` pushed to `origin` whatever the branch tracked,
  and `setUpstream` did not set an upstream. It now pushes to the branch's
  upstream remote, or to a `remote` the call names, falling back to `origin`;
  `setUpstream` pushes with `-u`. The approval for `git_push`, and for a
  `git push` run through `run_command`, shows the remote's URL, whether the
  GitHub repository is public, the target branch (and whether it is new), and
  the commits and diffstat that would go up.
- **Measured:** not run through an eval: no eval case pushes.

### 5.1.10 — grep without grep on PATH (2026-10)

PATCH: an existing tool's executable lookup and error text; no mechanism is
added, removed or re-defaulted.

- **What changed:** the `grep` tool ran `grep` from PATH. Git for Windows'
  default PATH setting adds only its `cmd` folder, so a machine with git and
  Git Bash could still have no `grep` for the tool to start. Every call then
  failed with ENOENT, reported as "Grep failed" with a regex hint, or — for a
  path-shaped pattern, or the relaxed search of a pasted snippet — as "No
  matches found", a false absence. On Windows the tool now uses the
  `usr/bin/grep.exe` beside the git on PATH, then the standard install
  folders. With no grep anywhere it is a tool error that says nothing was
  searched and points at `git grep`.
- **Measured:** not run through an eval; the eval machine has grep on PATH.
  On one Windows workstation 114 of 120 grep calls failed this way.

### 5.1.9 — a commit is looked at before it is made (2026-10)

PATCH: a new approval condition on existing tools; no mechanism is removed or
re-defaulted. 5.1.6–5.1.8 were held for PRs still open when this merged,
and are skipped.

- **What changed:** nothing looked at what a commit held. In one autonomous
  run the agent copied two gitignored folders (its own `.sidecar/logs` and
  `.sidecar/cache`) into a tracked folder and committed 757 files, 70.7 MB,
  then pushed them. `.gitignore` matches paths, so the copy was an ordinary
  new file. `git_commit` and a shell `git commit` now ask first, in every
  mode, when the commit would add copies of gitignored files (same content;
  dependency folders excluded), exceed 10 MB in total or 5 MB in one file,
  add more than 500 files, or hold a path over 200 characters. Declined, or
  with no one to ask, the agent is told not to commit them another way or
  push.
- **Measured:** not run through an eval; no eval case commits files like
  these. An ordinary source change passes every check.

### 5.1.5 — unrequested project-config changes need approval (2026-10)

PATCH: a new approval guard on the existing write tools and `run_command`; no
mechanism is added, removed or re-defaulted.

- **What changed:** edits, writes and deletes of package manifests and
  compiler, lint, test-runner and Python config, plus shell commands that
  rewrite them (`npm init`, `npm pkg set`, `tsc --init`, `sed -i`, redirects),
  need approval in every mode when the user's request names neither the file
  nor that kind of change. A declined or unanswerable change tells the agent to
  finish without it and say what it would need. Sub-agents judge against the
  user's request. (#351)
- **Measured:** agent eval, 3 trials per case, against the release-0133
  baselines. ministral-3 215/237 and gemma4:31b 233/237 on the shared cases
  (215 and 235); the gemma −2 is on large-file cases the guard never touched.
  The two new cases that ask for config changes: strict mode 3/3 on both,
  test script 3/3 on gemma and 1/3 on ministral (both misses are the model's
  own script). 8 unrequested config edits were declined; none was needed.

### 5.1.4 — an edit written out as a fake tool result runs (2026-10)

PATCH: a new recovery shape inside existing text-form tool-call recovery,
behind the same `codeAsTextRecoveryEnabled` flag. Models that call tools
natively are unaffected.

- **What changed:** text-form callers sometimes write an `edit_file` call and
  an invented result into the reply instead of calling the tool. When a turn
  parses no text-form calls, an `edit_file` or `write_file` call whose
  arguments sit in a `<tool_output tool="…">` block is salvaged and run
  through every normal guard and approval. Salvaged calls carry the
  `fake_output_` ID prefix. (#342)
- **Measured:** agent eval, 79 cases × 3 trials. qwen2.5-coder:7b 142 → 147/237,
  with the salvage firing in 11 trials (9 passed). ministral-3 213/237 and
  gemma4:31b 236/237 against 215 and 235 baselines, with no salvage firing.

### 5.1.3 — catch-up for fixes merged without a bump (2026-10)

PATCH: each change tunes a firing condition or a message inside an existing
mechanism; none adds, removes or re-defaults one. These merged between
2026-10-22 and 2026-10-28 while the version stayed at 5.1.2, so **a manifest
stamped 5.1.2 from after 2026-10-21 may include any of them — compare those
runs by commit, not by version.**

- **Completion gate:** package installs are not test or checker runs (#282);
  a test script that runs no test earns no test credit (#283); no read/write
  demands for files the request only quotes, or that don't exist (#325).
- **Reprompts:** no "no tool calls detected" to a model that finished (#285);
  check a reprinted "already done" when nothing changed (#303); a question or
  a "do not change" request is not a change request (#331).
- **Loop counting:** a shell command that edits a tracked file counts as an
  edit (#286); only applied edits count against edit_file's budget (#329).
- **edit_file:** a search == replace no-op is diagnosed correctly on CRLF
  files (#330); an edit that removes an import the file still uses is refused
  (#336); the dropped-definition refusal fires only where the edit would
  write, so a non-matching edit gets "search string not found" (#343).
- **Tool-call parsing:** every call in a multi-object fence is dispatched and
  calls quoted in prose are skipped (#301); a `<tool_call>` body's end is found
  with a string-aware scan (#333).
- **grep:** the pattern goes on stdin so quotes work on Windows, and an invalid
  regex is searched literally (#322).

### 5.1.2 — iteration ceiling by tier (2026-10)

PATCH: a threshold within an existing mechanism. Medium and weak are
unchanged.

- **Strong tier defaults to 150 iterations** (`maxIterations: 150` in
  `ScaffoldingProfile`) when neither the caller nor the user sets a ceiling.
  Medium and weak keep 50. On the 50-task SWE canary, claude-haiku-4-5 hit
  the 50-iteration ceiling on 32 of 50 tasks and resolved 25/50; at 150 it
  resolved 30/50, tying Claude Code, with no run reaching 150. (#237)
- **What wins over the tier default:** an explicit `sidecar.agentMaxIterations`
  (including an explicit 50), a skill's own `maxIterations`, and the SWE
  harness's `SIDECAR_SWE_MAX_ITERS` (default 50). `sidecar.scaffolding.overrides.maxIterations`
  pins the tier default itself.
- The setting's maximum is now 150.

### 5.1.1 — per-tool budgets are tiered (2026-10)

PATCH: thresholds and a reprompt string change inside an existing mechanism.
Medium-tier runs are unchanged; strong-tier runs are not comparable to 5.1.0 on
tool-heavy tasks.

- **Strong tier lifts the tool budgets.** `run_command` 15→60, `read_file`
  25→50, `grep`/`search_files` 15→40, `list_directory` 10→20. On the 50-task SWE
  canary, the medium budgets refused claude-haiku-4-5 in 40/50 runs, mostly
  `run_command`, which is its test runs. The model routed around the cap by
  spawning subagents for a fresh budget, calling `ask_user` in autonomous mode,
  and deleting its own repro scripts. Claude Code, on the same model and tasks
  with no caps, peaked per task at 51 non-search shell calls, 50 searches and 26
  reads. ([#236](https://github.com/nedonatelli/sidecar/issues/236))
- **The refusal only points at `ask_user` when a clarification UI can answer it.**
  A headless run (the SWE driver, the eval) has none, and was told to ask anyway.
- **Refusals are recorded** as `tool_budget` decisions, so trajectories and
  `summarizeDecisions` count them.

Measured (Haiku 4.5, canary, scaffold-on, 150 iterations): **31/50** against
30/50 at 5.1.0. That's 4 gained and 3 lost, McNemar p = 1.0, so resolve rate is
**neutral**. Across all 50 tasks, refused calls went from 157 to 15 (runs hitting
a budget: 40 → 8) and `spawn_agent` workarounds from 45 to 0. The remaining 15 are
`run_command` at its new cap of 60, on 8 tasks: SideCar runs searches through
`run_command` too, so it needs more shell calls than Claude Code's split counts
suggested. Mean turns rose 60→69 at flat wall time, because work the subagents
used to do now runs in the main loop. The change ships for run correctness, not
score. Full comparison: `bench/swe/results/2026-10-20-haiku45/`.

### 5.1.0 — the adversarial critic is removed (2026-08)

MINOR: a scaffold mechanism was **removed**, so the scaffold descriptor no
longer carries a `critic` feature key. Behavior is unchanged for default
installs (the critic shipped default-off), but manifests either side of this
boundary differ in shape.

- **Critic removed entirely.** The adversarial critic (`critic.ts`,
  `criticHook.ts`, the `analysisCritic` hook, `sidecar.critic.*` settings, the
  `critic` router role, the `critic-only` ablation arm, and the
  `runLlmCritic` scaffolding-profile trigger) is deleted. It had shipped
  default-off since the SWE-bench ablation measured it as actively harmful
  (~7.5× faster termination, MORE empty patches — a blocking model-judges-model
  verdict sent weak models chasing phantom findings and over-editing). With no
  measured benefit and a real maintenance cost, it is gone rather than dormant.
  Deterministic verification (completion gate, lint, tests, syntax) remains the
  load-bearing layer.

### 5.0.0 — checks must PASS, and silence is not an answer (2026-08)

MAJOR twice over: a gate's verification semantics changed (red-check refusal)
and a new default-on mechanism was added (empty-turn reprompt). Results either
side of this boundary are **not** directly comparable.

- **Red-check completion gate.** The gate verified that checks RAN, not that
  they PASSED — v0.122 gemma4 ran `tsc --noEmit`, saw both errors, wrote
  "this is expected, the compiler hasn't picked up the change," and finished
  with a broken import (`rename-propagates-to-cross-file-caller`, the one
  fleet-universal failure). A failing verification result (shared
  `isFailingCheckOutput` predicate, single-sourced with the 4.0.4 reprompt
  escapes) now refuses completion at most twice, with wording that explicitly
  allows an honest could-not-complete report to exit. A new mutation stales
  the flag — the model is fixing, and the normal re-verification
  requirements re-arm it. Fix work in response is primary work: the
  keep-best ratchet does not arm on this injection.
- **Empty-turn reprompt.** A turn with no text and no tool call ended the
  run as 'natural' completion. Observed as recorded failures on three models
  (granite ×2, deterministic across runs; ministral ×1), always right after
  a successful read. One bounded continue-reprompt; recurring silence still
  ends the run.
- **Tool prompt surface** (same batch): ask_user replies framed as
  `The user answered: "…"` in the standard tool_output wrapper — the only
  bare-string result on the surface was being discounted (north-mini-code
  re-asked an already-answered question); search_files retries bare terms as
  name substrings and teaches names-vs-contents; run_tests' no-runner hint
  is workspace-aware (no more pytest suggestions at TypeScript); read_file
  on a directory names list_directory instead of leaking raw EISDIR.
- **Eval-harness companion** (not scaffold runtime): the cooperative user
  now also answers a run that ends on a genuine clarifying question in chat
  text, once, so ask-in-text models are measured on whether they USE the
  answer — the same bar the ask_user path has always had.

### 4.0.4 — intent-aware reprompt escapes: run state over request phrasing (2026-08)

PATCH. Firing-condition tuning within the action-reprompt and fence-coercion
mechanisms — no change to which mechanisms run.

The "No tool calls detected" trigger classified turns by the REQUEST's shape
(action verb + file path) with no awareness of run state, so it fired on
text-only turns that were the legitimate end of the work. Two evidence-keyed
escapes:

- **Read request already answered**: the request is read-only
  (`!isMutationRequest`) and non-error read-shaped results exist since the
  user's real message — the text-only turn is the deliverable.
- **Mutation verified done**: a successful mutation is followed by a CLEAN
  verification result (run_command/run_tests/get_diagnostics, no error flag,
  no failing-output signature). The text-only turn is a completion summary.
- **A red check blocks the second escape outright** — nonzero exit codes,
  `error TS…`, `FAILED`, `Traceback` keep the pressure on. (gemma4,
  2026-08-07: rationalized failing tsc output and quit with a broken import;
  no escape may make that exit easier.)
- **Deferred-intent text keeps the reprompt** regardless of prior work —
  "Next, I will…" then stopping is still a stall.
- Not included (needs an A/B): a clarifying-question escape. It would fight
  the measured "Shall I proceed?" stall-detection clause; distinguishing
  disambiguation-with-candidates from permission-stalling is future work.

### 4.0.3 — cycle detection distinguishes hammering from recovery (2026-08)

PATCH. Threshold and exemption tuning within the cycle-detection mechanism —
no change to which mechanisms run.

The tolerances were inverted: blind byte-identical resubmission got
`cycleDetectionMinRepeats + 1` = **11** chances, while the prescribed recovery
loop (read the file, then retry — exactly what the edit errors instruct) formed
a length-2 pattern that bailed after **2** cycles, before `edit_file`'s
3rd-failure escalation tier could run.

- **Consecutive-identical threshold decoupled and fixed at 4.** As config+1 it
  silently rose 4→11 when the normalized default went 3→10 — tolerance meant
  for varying-content retries applied to resubmissions that get the same
  deterministic answer every time.
- **New identical-mutation pass**: byte-identical mutation calls counted
  ACROSS interleaved reads; 4th occurrence bails. Evidence: gemma4
  (`thinking-missing-await-in-loop`) sent one failing edit at positions
  10/14/15/17/18 — longest consecutive streak 2, so nothing fired until a
  [read, edit, edit] block happened to repeat verbatim.
- **Recovery-shape exemption** for length-2..4 pattern bails (exact and
  normalized): a pattern containing a read of a file under active mutation is
  the model doing work — reading a larger slice, retrying per instructions.
  Truly stuck variants still bail via the identical-mutation pass (a
  content-identical pattern necessarily repeats its mutation byte-for-byte).
- Granite baseline evidence: `no-op-recognition`, `run-fix-iteration-cycle`,
  `thinking-semantic-version-compare`, `dogfood-rename-no-corruption` all died
  as "pattern of length 2/3" mid-recovery.

### 4.0.2 — the "already done" signal disarms the act-now machinery (2026-08)

PATCH. Firing-condition tuning within two existing mechanisms — no change to
which mechanisms run.

- **Action reprompt stands down** when the newest tool evidence is a
  "No change needed" / already-applied result. A text-only completion turn
  after that signal is the model obeying the message's own instruction ("if
  the task is complete, say so and finish") — re-prompting it to use tools
  re-entered the edit loop.
- **Fence-write coercion stands down** under the same evidence: a final-state
  code fence after "No change needed" is a completion summary, not an
  unapplied edit, and synthesizing a `write_file` from it fed the loop.
- **Evidence walk**: newest-first through tool-result batches, past read-only
  results and synthetic `[`-prefixed injections; any successful mutation
  ("File edited/written") or the user's real request ends the walk. Marker
  predicate (`isNoChangeNeededResult`) single-sourced with the completion
  gate's no-op-edit bookkeeping.
- **Why**: without this, 4.0.1's messages and the loop fought each other —
  gemma4 obeyed "say so and finish" and was re-prompted straight back into
  re-fixing an already-correct file (fix-wrong-comparison-operator,
  2026-08-05: 14 wasted iterations). Both suppressions log, so firing counts
  are observable in run logs.

### 4.0.1 — landed-fix recognition in the rewrite guards (2026-08)

PATCH. Tunes recognition within two existing guards — no change to which
mechanisms run.

- **`isEditAlreadyApplied` gains an exact-outcome signal**: the edit is
  reported "already applied" when the replacement text is present verbatim
  exactly once and the searched-for text is gone. The token heuristic compares
  identifier sets, so an edit whose only delta is an operator (`a < b` →
  `a >= b`) was invisible to it and read as "search string not found" forever.
- **The enforce-edit-over-rewrite guard confirms instead of blocking** when the
  write content is identical (modulo CRLF / trailing newline) to the file's
  current state — "No change needed … the file is in the state you want" —
  instead of claiming the rewrite "keeps re-introducing the bug".
- **Evidence** (gemma4:e4b, `fix-wrong-comparison-operator`, 2026-08-02 and
  2026-08-05 trajectories): the fix landed via `edit_file` on iteration 2 and
  verified clean with `tsc --noEmit`; the model then burned 14 iterations
  re-sending the edit ("search string not found") and re-stating the file
  (blocked with the clobber lecture), never once being told the fix was in.
  Both retry shapes now get an explicit "already done — finish" signal.

### 4.0.0 — edit_file collapses to one operation (2026-07)

MAJOR. A mechanism was removed and the repair path changed, so results either
side of this boundary are **not** directly comparable.

- **`insert_before` / `insert_after` / `new_text` are gone**, along with the V2
  insert convention (`editFile.insertApiV2`) and the `splitFusedAnchor` recovery.
- **Why:** the field names contradicted their own semantics. `insert_after` was
  documented as the payload while its name reads as a position, and the V1 schema
  declared no field for the payload at all — so a model taking the plain-English
  reading had nowhere to put the new code. It was not improper tool use; the
  intent was inexpressible.
- **Evidence** (gemma4:e4b, `lh-calculator-session`, 3 reps per arm, frozen HEAD,
  thinking on): ten pathological events under the V1 insert surface — eight
  bounces for a dropped `path`, eight fused-anchor "recoveries" that reported
  `File edited` while duplicating text five times over, two resulting ambiguity
  errors — versus **zero** of any kind under V2. Pass rate 1/3 → 2/3, which at
  n=3 is noise; the mechanism counts are the result.
- **Rather than ship the naming fix**, the surface is gone. Every comparable
  agent (Claude Code, Aider, Cline, OpenAI apply_patch) exposes a single
  span-replacement primitive, because one unambiguous operation beats several
  overlapping ones. Insertion is now the standard idiom: anchor in `search`,
  anchor repeated in `replace` alongside the new code.
- **Risk carried:** `insert_*` existed to prevent weak models sending only the
  new text in `replace` (which means _delete the function_ — qwen2.5-coder and
  llama3.2 both failed that way in v0.119). The compensating guards are the
  duplicated-tail repair, the missing-`search` inference and the syntax gate.
  That regression must be re-measured, not assumed.

### 3.1.0 — adaptive scaffolding on by default + learned tiers (2026-07)

MINOR. The default arm composition changed, so runs either side of this boundary
compare only when their per-arm feature snapshots match.

- **`sidecar.adaptiveScaffolding.enabled` defaults to `true`.** Scaffolding is now
  tuned to the model's capability tier out of the box.
- **Tiers are learned, not parsed from the filename.** `parseParamSizeB` read
  `qwen2.5-coder:7b` (5/5 dogfood) and `llama3.2` (2/5) as the same `weak` tier,
  and could not parse `qwen3.5:latest` at all. Precedence is now: user override →
  observed performance in this workspace → tested baseline (`modelBaselines.ts`) →
  name heuristic. Promotion requires the model to have succeeded WITHOUT the
  scaffolding ever firing; demotion needs only failures. (Promoting on success
  alone is circular — a model may be succeeding _because_ of the scaffolding.)
- **`strong` no longer cuts the verification budget.** `maxActionReprompts` and
  `maxGateInjections` were 1; both are back to 2, at parity with `medium`. Strong
  keeps only the latency relaxations (burst cap 16, compression 0.75, deeper
  compaction).

Evidence for the flip:

| tier     | verdict                                                                                                                                                                                                                                                                                                                                                                                 |
| -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `medium` | **Provable no-op.** Every knob is now BUILT from the constant its call site falls back to, so "flag on" and "flag off" are the same run. Pinned by `scaffoldingProfileNeutrality.test.ts`.                                                                                                                                                                                              |
| `weak`   | **Measured flat.** llama3.2 2/5→2/5, ministral-3 5/5→5/5, granite4.1 5/5→5/5 (dogfood, 2 trials, both arms). Not one case moved.                                                                                                                                                                                                                                                        |
| `strong` | **The cut was never justified.** Against claude-sonnet-5: the action reprompt fired in **10/10 runs** — a frontier model narrates instead of acting at least once per task — so a budget of 1 runs permanently at its ceiling. The completion gate injected **0 times**, so the 2→1 cut had never been exercised at all: absence of evidence, not evidence of safety. Budgets restored. |

Note that a `weak` tier's `runLlmCritic: false` is not a guard removal on a default
install — the critic is opt-in (`sidecar.critic.enabled` defaults false) and is
checked before the tier is consulted.

### 3.0.0 — always-on dispatch guards + edit-recovery + text-repair (2026-07)

MAJOR. Shared-path changes, each verified against a live trajectory:

- **Example-replay guard** (always on, no flag): the executor bounces any tool
  call whose arguments verbatim-match the example embedded in that tool's own
  description — restricted to examples with ≥2 arguments, because a legitimate
  single-key call can collide with a single-arg example by coincidence (an
  eval fixture independently chose `src/utils.ts`, the exact path in
  `read_file`'s example). Evidence: llama3.2 replayed the `ask_user` auth-flow
  example (3 args) on a bare "hi" (live chat) and the `edit_file` example
  (3 args) on "thanks, great work!" (guard-probe sweep, 5 models × 4 config
  arms — the only replay signature that fired in 100 probe cases).
- **Escalating dispatch bounces**: schema / malformed-JSON / example-replay /
  unknown-tool bounce messages escalate on consecutive identical repeats
  (2nd: do-not-resubmit; 3rd+: stop-retrying-change-approach) and reset on any
  successful call of the tool.
- **textParsing repair expansion**: the bare-JSON path recognizes the OpenAI
  function-call shape (`{"type":"function","function":{name,parameters}}`) and
  salvages truncated emissions missing the final brace (both observed live from
  llama3.2 — previously dropped silently, making the model look like it
  "chose" not to act). The bare-JSON scanner also counts braces string-aware:
  it previously ran its depth off on a `{` inside a JSON string value, so a
  perfectly-formed rename arrived as `edit_file({})`.
- **Two-tier edit recovery**: when a model's `search` does not match, the intent
  matcher APPLIES its guess only when the winning region beats the runner-up by
  ≥3 distinctive words, and otherwise SUGGESTS the region and writes nothing.
  The bar is measured, not chosen: over 1,700 real edits mined from eleven
  repositories' git history, that margin commits 177 times and is wrong zero
  times, where margin 1 is wrong 6.7% of the time. Suggest-only is the safe
  alternative but costs capability (qwen2.5-coder 5/5 → 3/5 on dogfood); this
  keeps the recovery at zero measured corruption risk.
- **Action reprompt actually fires**: it had been dead on every turn following a
  tool call (tool results are `role:'user'` messages with no text, and that empty
  text was read as the user's intent), so a model that read a file and then
  described the edit in prose terminated as "done" with the file untouched.

Cross-boundary comparability: NOT comparable for weak-model runs —
llama3.2-class models gain tool calls that 2.x silently lost, so resolve/pass
rates measured before and after this version differ for harness reasons, not
model reasons.

### 2.1.0 — keep-best ratchet default-on (2026-07)

MINOR. `sidecar.scaffolding.keepBest` defaults to **true**: every default-config
run now arms the ratchet at the scaffold boundary and reverts unproven
scaffold-tail changes at termination. Evidence (150-run 3-arm SWE campaign,
qwen2.5-coder:7b, Verified N=50): over-engineering rate 36.6→29.6KB mean patch,
6/50 live reverts, no possible resolve harm (0 resolves in all arms — the
resolve non-regression is vacuous at this weight class and must be re-verified
on a resolvable class; recorded in the ROADMAP Prove-or-Prune Ledger). The
asymmetry that justified default-on: the completion gate (whose tail-pressure
causes the damage) has always shipped default-on; its counterweight should too.

### 2.0.1 — keep-best ratchet threshold tightened (2026-07)

PATCH. `DEFAULT_OVER_ENGINEER_BYTES` (in
[`keepBestRatchet.ts`](https://github.com/nedonatelli/sidecar/blob/main/src/agent/loop/keepBestRatchet.ts)) tightened from
4096 to 0. A local SWE-bench repro of scaffold-on bail-early found a concrete
case — a 536-byte wrong edit to an unrelated file, driven by a cycle-detection
bail — that slid under the old 4 KB threshold untouched. A byte-size gate alone
can't tell a legitimate small addition from a wrong one, so the default now
reverts **any** scaffold-tail growth that didn't earn a proven test-signal
improvement (a new passing test, or the project suite going green). Raise
`sidecar.scaffolding.keepBestOverEngineerBytes` (or `RatchetOptions.overEngineerBytes`)
to tolerate some unverified growth again. No mechanism added/removed —
comparable with 2.0.0 runs as long as both used the ratchet at all; note the
threshold value itself when comparing patch-bloat-sensitive results.

### 2.0.0 — verification-vertical + do-no-harm (2026-07)

Adds, over 1.x (superseded — the current baseline is 4.0.0, top of the registry above):

- **Keep-best ratchet** (`keepBestRatchet`) — Pareto-safe scaffolding: snapshot →
  apply → re-verify → revert on regression. Scaffolding can't turn a passing run
  into a failing one. _Default OFF._
- **Mutation testing** (`mutation_test` tool) — verify-the-verifier.
- **§5 analytic-bound gate** (`analyticBoundsGate`) — a declared value bound not
  enforced in code is flagged/blocked. _Default OFF (advisory always)._
- **§5 property-based test synthesis** (`synthesize_property_test` tool).
- **Prompt-injection guard** (`injectionGuard`) — fence untrusted tool output as
  data. _Default ON._
- **Strengthened tier-1 tool-call repair** — raw-control-char escaping inside
  string values (multi-line `write_file`/`edit_file` recovery), NaN/Infinity.

**Note on the ablation arm:** at 2.0.0 the SWE-bench `scaffold-on` arm
([`bench/swe/arms.ts`](https://github.com/nedonatelli/sidecar/blob/main/bench/swe/arms.ts)) still enables only the pre-2.0
mechanism set — **completion gate · critic · auto-fix · adaptive scaffolding ·
impact gate · numerical-contract gate**. The 2.0 additions are built but not yet
opted into the arm, so a 2.0.0 `scaffold-on` run isolates the _established_
scaffold. The version differs from 1.x because the SHARED path (repair internals,
gate wiring) changed. (2.1.0 shipped that comparison — see its entry above —
followed by 2.0.1, 3.0.0, 3.1.0, and the current 4.0.0.)

### 1.x — pre-2026-07 baseline

Completion gate · adversarial critic · auto-fix · adaptive scaffolding · impact
gate · numerical-contract gate. (Not retroactively versioned; treated as the 1.x
band. Runs from this era lack a `scaffoldVersion` field in their manifest.)

## How it's recorded

- **`run.manifest.json`** (per SWE-bench run) — `scaffoldVersion` + a per-arm
  `scaffold` snapshot (`describeScaffold({...config, ...armOverride})`), so each
  arm's exact active mechanisms are logged.
- **Ablation report** (`ablation.md`) — the reproducibility envelope prints
  `scaffold version: X.Y.Z`.
- **Comparing runs:** match `scaffoldVersion` AND the per-arm feature snapshot.
  If they differ, the delta between two campaigns may be scaffold change, not
  model/task change.
