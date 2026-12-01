# AGENTS.md

Conventions an AI agent needs in order to work in this repo without re-deriving
them. Coding standards, the test layout, and the commit workflow live in
[CONTRIBUTING.md](CONTRIBUTING.md) — this file covers only what that doesn't.

## Issue tracker

Issues live as GitHub issues in `nedonatelli/sidecar`, managed with the `gh`
CLI. Publish specs and tickets there; a bare `#42` refers to an issue in that
repo. External pull requests are not treated as a request surface.

## Triage labels

| Label             | Meaning                                    |
| ----------------- | ------------------------------------------ |
| `bug`             | Something is broken                        |
| `enhancement`     | New feature or improvement                 |
| `needs-triage`    | Not yet evaluated                          |
| `needs-info`      | Waiting on the reporter                    |
| `ready-for-agent` | Fully specified; an agent can implement it |
| `ready-for-human` | Needs human judgement to implement         |
| `wontfix`         | Evaluated and declined                     |

## Architecture Decision Records

ADRs live in [`docs/adr/`](docs/adr/). Read the ones covering an area before
changing it, and don't re-litigate a decision recorded there.

`docs/` is published as a Jekyll site, so a new ADR must follow the existing
shape or it breaks the build:

- **Three-digit** numbering (`007-…`), not four.
- Front matter with `title: "ADR-007: <title>"` and `layout: docs`.
- A row added to the index table in [`docs/adr/README.md`](docs/adr/README.md) —
  an ADR missing from it is invisible to readers.
- Body follows the Nygard template, with a `**Date**: YYYY-MM` line.

There is no `CONTEXT.md` domain glossary; the ADRs and CONTRIBUTING.md are the
written record.

## Scaffold version

Any change to how the agent behaves in a run bumps `SCAFFOLD_VERSION` in
[`src/agent/scaffoldVersion.ts`](src/agent/scaffoldVersion.ts) **in the same
PR**, with an entry in that file's changelog and a section in
[`docs/scaffold-versions.md`](docs/scaffold-versions.md). Benchmark manifests
are stamped with it, and runs are compared by it.

- **Counts:** the completion gate and other gates, reprompts, guards and
  refusals in tools (edit_file, write_file, run_command, grep…), the text of
  tool results and escalations the model reads, budgets and cycle detection,
  tool-call parsing and repair, the system prompt and tool descriptions.
- **Doesn't count:** backends and transports, UI, the bench harness and
  scorer, docs, tests.
- **Level:** the semver table in `docs/scaffold-versions.md`. Tuning inside
  an existing mechanism is PATCH, which is most fixes.
- **An eval-pending PR** adds the bump as its last commit once the results
  are posted, so the evaluated commit and the merged behavior are the same.
  If another bump merges first, take the next number.

## Making and reviewing changes

- Size a change by the "smallest complete change" rules in
  [CONTRIBUTING.md](CONTRIBUTING.md#the-coding-loop): scope first, then the
  first option that fully works.
- A review reads the code the change touches, not just the diff: callers of
  any changed function, and the files that use a renamed or reshaped value.
  Each finding says what the code does, what goes wrong and when, the fix,
  and what happens if it isn't fixed.
- End every report on a change with what you skipped or didn't check, and
  any risk that's left.
