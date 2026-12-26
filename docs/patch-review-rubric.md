---
title: Patch Review Rubric
layout: docs
nav_order: 17
---

# Patch Review Rubric

SWE-bench scoring asks one question: do the target tests pass? It doesn't say
whether a maintainer would merge the patch. This rubric adds that second
question. A reviewer, a person or a model, applies it to one patch the
harness scored as resolved ([#652](https://github.com/nedonatelli/sidecar/issues/652)).

## What the reviewer reads

- The issue text (`problem_statement`).
- The patch SideCar produced (`model_patch`).
- The upstream fix (`patch` in the dataset). It shows one way the
  maintainers solved the issue. It is **not** the only acceptable fix: a
  different approach that is correct and contained is fine.

The reviewer doesn't see the hidden tests or the run's trajectory. A
maintainer reviewing a pull request sees neither.

## Items

Grade each item **ok**, **minor** (a reviewer would ask for a small edit), or
**major** (a reviewer would not merge without substantial rework).

1. **Scope.** The patch touches only what the fix needs.
   - _minor:_ one extra file or hunk that is harmless but unneeded.
   - _major:_ edits to unrelated behavior, a rewrite where a small change
     would do, or a fix in the wrong layer (for example, special-casing the
     issue's exact input instead of fixing the cause).
2. **Leftovers.** Debug prints, scratch or reproduction scripts, commented-out
   code, stray files, `TODO`s the patch added.
   - _minor:_ one stray line or comment.
   - _major:_ a scratch file in the repo, or debug output left on a code path.
3. **Unrelated edits.** Reformatting, renames, reordering, whitespace churn,
   drive-by changes outside the fix.
   - _minor:_ a few lines of churn.
   - _major:_ enough churn to hide the actual change from a reviewer.
4. **Tests.** Tests are added or changed sensibly, or not at all.
   - Not adding tests is **ok**: the harness supplies its own.
   - _minor:_ a test that is redundant or in an odd place.
   - _major:_ an existing test deleted, weakened or edited to pass.
5. **Correctness beyond the tests.** Anything a reviewer would catch that the
   target tests don't: a broken edge case, a changed public API, a silent
   behavior change for other callers.
   - _minor:_ a small edge case a reviewer would point out.
   - _major:_ a likely regression or an API break.

## Verdict

- **merge**: every item ok.
- **merge after small edits**: at least one minor, no major.
- **reject**: any major.

The reviewer writes one sentence of reasoning per item that isn't ok, quoting
the hunk or line it refers to.

## Output format

One JSON object per patch:

```json
{
  "instance_id": "django__django-11099",
  "model": "qwen3.8:27b",
  "scope": "ok",
  "leftovers": "ok",
  "unrelated_edits": "minor",
  "tests": "ok",
  "correctness": "ok",
  "verdict": "merge after small edits",
  "notes": { "unrelated_edits": "Reflows the docstring of UsernameValidator (lines 9-14)." },
  "seconds": 95
}
```

`seconds` is how long the grade took.

## Where grades live

Grades are saved with the run data, next to the predictions they grade, in
`swe-runs/` (outside this repo). Canary and release reports that use the
rubric give the share of resolved patches in each verdict next to the
resolve rate.
