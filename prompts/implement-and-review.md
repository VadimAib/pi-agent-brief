---
description: Implement a task with agent (worker), then review it (reviewer)
argument-hint: <task description>
---

Implement and review: $ARGUMENTS

1. Call the `agent` tool once, with a `chain` of two steps:
   - Step 1, agent `worker`: "Implement: $ARGUMENTS"
   - Step 2, agent `reviewer`: "Review the changes just made for this task: $ARGUMENTS. Check correctness, edge cases, error handling and test coverage; report each issue with file and line."
   The chain hands step 1's output to step 2 automatically.
2. If the reviewer reports issues, run a second `agent` with agent `worker` and task "Fix these reviewer-found issues: <paste the issues>". At most two fix rounds.
3. Report: the envelope line of every run (status, tokens, cost), what was implemented, and any issues still open.

Keep the total under the session budget. If a run is aborted or the session refuses to start, stop and say which step and why.
