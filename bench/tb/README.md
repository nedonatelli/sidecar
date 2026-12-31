# Terminal-Bench 4.1 under Harbor

Runs SideCar's agent loop on [Terminal-Bench](https://github.com/harbor-framework/terminal-bench) 4.1 tasks, graded by Harbor's own verifiers (#664). The feasibility study and its measurements are in #393.

## How it fits together

```
Harbor (WSL)                         task container
  └─ SideCarAgent (sidecar_agent.py)   /app  ◄── bind mount ──┐
       └─ vitest tb.eval.ts                                    │
            ├─ file tools ──────────► host copy of /app ───────┘
            └─ run_command ─► $SHELL = wrapper "bash"
                               └─ docker exec -i -w /app <container> bash
```

- **Files.** `run_task.sh` copies the task image's work directory to a host folder and passes it to Harbor as a bind mount over the same directory. SideCar's file tools work on the host copy, and the container sees the same files.
- **Paths.** Instructions and command output name the container path (`/app/...`). `pathMap.ts` turns a file tool's container path into a workspace-relative one (`/app/src/x.py` becomes `src/x.py`, `/app` becomes `.`) and translates the host folder back in what the tools return, so the model only sees container paths. Relative, because the file tools refuse absolute paths. Content arguments (`content`, `search`, `replace`) are never rewritten.
- **Commands.** SideCar's persistent shell uses `$SHELL` on Linux when it's named `bash`. The agent writes a wrapper by that name that runs `docker exec` into the task container, so `cd` and environment carry between calls as usual.
- **Model calls** stay on the host. Tasks without internet access need nothing special.
- **Grading** is Harbor's, in a separate verifier container after the agent finishes. The runner never sees the tests.

`run_command`'s Windows shell path is not exercised here: every command runs in the task's Linux container.

## One-time setup (WSL)

- Docker with the Compose plugin.
- Harbor in a venv: `uv venv ~/tb41/.venv && uv pip install harbor`.
- The tasks: `harbor download terminal-bench/terminal-bench@4.1.0 -o ~/tb41/tasks`. Task files carry a canary GUID, so they stay out of this repo.
- Node 24 under `~/.local/node`, and a Linux checkout of this repo with its own `npm ci` and `npm run copy-grammars`. Native modules differ from a Windows checkout.
- Ollama reachable from WSL. On Windows, that's mirrored networking: `networkingMode=mirrored` under `[wsl2]` in `%UserProfile%\.wslconfig`.

## Running a task

```bash
. ~/tb41/.venv/bin/activate
export TB_TASKS=~/tb41/tasks/terminal-bench SIDECAR_TB_REPO=~/sidecar-tb
bench/tb/run_task.sh html-js-filter qwen3.5:9b ~/tbruns/smoke 40
```

The last argument is the agent's cap in minutes (default 40). Harbor's own timeout, the backstop, is set 10 minutes past it.

Each task writes a Harbor job under `<out>/jobs/<timestamp>/<task>__<id>/`:

| Path                           | What                                                                                                                                                                                                     |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `verifier/reward.json`         | Harbor's grade                                                                                                                                                                                           |
| `agent/sidecar/summary.json`   | model, scaffold version, thinking level, turn and tool limits, duration, termination, whether the run ended on promoted thinking (`endedOnPromotedThinking`), tool calls, turns, tokens, decision counts |
| `agent/sidecar/trajectory.log` | the live per-step log                                                                                                                                                                                    |
| `agent/runner.log`             | the vitest output                                                                                                                                                                                        |
| `result.json`                  | Harbor's record of the trial, with phase timings                                                                                                                                                         |

Runner environment (set by `run_task.sh`, or by hand):

| Variable                                               | Meaning                                                                                                  |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `SIDECAR_TB_MODEL`                                     | model name                                                                                               |
| `SIDECAR_TB_TIMEOUT_MS`                                | the agent's cap                                                                                          |
| `SIDECAR_TB_MAX_ITERS`                                 | turn limit; default is the same per-model ceiling SWE runs use (50 for most models)                      |
| `SIDECAR_TB_TOOL_BUDGETS`                              | per-tool call limits on top of the product's, `tool=N,tool=N`; the product allows `run_command` 15 calls |
| `SIDECAR_TB_CONTEXT_TOKENS`                            | context window, as for SWE runs                                                                          |
| `SIDECAR_THINKING_EFFORT` / `SIDECAR_DISABLE_THINKING` | thinking level, recorded in `summary.json`                                                               |
| `SIDECAR_TB_RAW_CAPTURE`                               | `true` saves Ollama's raw output for each thinking-only turn in the job's `ollama-raw/` folder (#672)    |
| `OLLAMA_HOST`                                          | defaults to `http://localhost:11434`                                                                     |

## Not supported yet

- **Tasks whose work directory is `/`.** It can't be mounted over; `run_task.sh` stops with a message.
- **Tasks without a prebuilt image.** All 66 in 4.1 have one.
- **The three GPU tasks.** They need the GPU Ollama is using.

## Results

Results carry ADR-006's envelope: dataset `terminal-bench/terminal-bench@4.1.0`, the image digests pinned in each `task.toml`, the Harbor version, SideCar's scaffold version, the model and its thinking level.
