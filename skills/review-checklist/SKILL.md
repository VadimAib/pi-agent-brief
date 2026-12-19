---
name: review-checklist
description: "Checklist for reviewing code changes: correctness, edge cases, error handling, tests, naming, consistency."
---

# Review checklist

Review in this order; stop early only when a blocking correctness issue is found.

1. **Correctness** — does the change do what the task says? Trace the main path and one failure path end to end.
2. **Edge cases** — empty or missing input, boundaries (zero, one, max), concurrency, non-ASCII, platform-specific paths.
3. **Error handling** — errors are caught where they can be acted on and surfaced with their cause; they are not silently swallowed or re-thrown as noise.
4. **Tests** — each behaviour change has a test that would fail without the change. Name the missing ones.
5. **Naming and structure** — names match responsibilities; no dead code, no unused imports, no new dependency without reason.
6. **Consistency** — follows the surrounding code's conventions: error-reporting shape, units, indentation, comment style.

Report format: one block per issue — file, line, what is wrong, why it matters, suggested fix. End with a one-line verdict: `safe to merge` or `needs changes`.
