# Contributing

## Setup

```bash
npm install
npm run typecheck
npm test
npm run test:harness
```

`npm run typecheck` is `tsc --noEmit`. `npm test` is `vitest run`. `npm run test:harness`
is `node tests/harness.mjs`, a headless dispatch suite against a fake `RpcClient`; it
exits 1 on the first failure.

`pi -ne -e ./index.ts` loads the extension in a throwaway session. It proves the module graph
loads and the tool registers; it does not prove a real child spawns.

## Layer map

Each module has one job. A module that needs a lower layer's data receives it as an
argument; reverse calls are not allowed.

| Module | Job |
|---|---|
| `src/index.ts` | wiring and lifecycle only; no logic, no I/O of its own |
| `src/schema.ts` | the two tools' JSON schemas; pure data |
| `src/agent-tool.ts` | the `agent` tool body: plan validation, background/foreground split, job lifecycle, envelope; takes an `AgentToolRuntime` |
| `src/agent-result-tool.ts` | the `agent-result` tool body; reads the job store, never dispatches |
| `src/tool.ts` | mode validation, dispatch; never spawns a process |
| `src/runner.ts` | the only module allowed to touch `RpcClient` or a child process |
| `src/permissions.ts` | pure rule evaluation plus `realpath` and `enforceToolCall`; shared by parent and child |
| `src/budget.ts` | pure arithmetic over accumulated usage; no process or clock access |
| `src/records.ts` | the only module calling `pi.appendUsage` / `pi.appendEntry` |
| `src/result.ts` | truncation, envelope, `outputSchema`; pure formatting |
| `src/ui.ts` | rendering only; never dispatches work |
| `src/agents.ts`, `src/skills.ts` | resolution and validation; no side effects |
| `src/confinement.ts` | integration with the pi-confinement Pi extension via `pi.events` channel `pi-confinement:state`; fail-closed on `"unavailable"`; no dispatch of its own |
| `src/jobs.ts` | background job store: `BriefJob`, `jobs` Map, job lifecycle; extracted from `index.ts` (Q104) |
| `src/live.ts` | live step widget: `ActiveStep`, `onStepStart/End`, `renderStepWidget`, progress ticker; extracted from `index.ts` (Q104) |
| `src/wake.ts` | background-job wake-up: debounce, busy/dialog gates, quiet-after-abort (Q108) |

`budget.ts` never imports `runner.ts`; `ui.ts` never imports `tool.ts`.

## Tests

A change is verified only when `npm run typecheck` passes and the test covering it
exists and passes.

- Permission and budget changes come with a unit test.
- Dispatch changes come with a harness scenario in `tests/harness.mjs`.
- A new module needs a test file and a row in the layer map above.

If no test covers a change yet, say so and name the command you could not run.

## Style

- Zero runtime dependencies. A new dependency needs a decision-log row first.
- Prose in `README.md` and `CHANGELOG.md` may use typographic punctuation. `src/` and
  `tests/` stay ASCII except the launch-widget display glyphs (`agent · …`, `▸ …`, `✓ …`);
  a header-comment em-dash is the only other tolerated non-ASCII.
- No timers without work.
- Namespaced public names; no bare globals.
- The harness is the house pattern: one process, a results table, non-zero exit on
  failure. It is verified to fail on a deliberate break, so it is not a no-op.

## Boundaries

- `LICENSE` stays byte-identical to the upstream MIT text.
- Never write `.env`, `.env.*`, or any file holding a token or API key.
- Agent frontmatter is a load contract: an unknown field is a load error, never ignored.
- `effect: ask` in a permission rule is a load error. A headless child has no one to ask.

## Pull requests

Keep the diff to one concern. State the command that proves the change and its output.
Do not bump the version in a feature PR; releases are cut separately.
