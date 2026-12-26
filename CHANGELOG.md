# Changelog

All notable changes to `pi-agent-brief` are documented here.

## [1.3.0] — 2026-12-26

### Added
- README: "When to use `agent`" section — describes `agent`'s niche (simple, predictable delegation; one call returns one digest; no mid-run steering, cancel, or iterate-until criterion) so the model can distinguish it from orchestration tools without naming them.
- `promptGuidelines` on the `agent` tool: explicit criteria for when `agent` fits (bounded delegation, exact per-run cost figures, opt-in ceiling) and when it does not (mid-run control: steer, cancel, iterate-until criterion).

### Changed
- `package.json`: version `1.2.0` → `1.3.0`.

## [1.2.0] — 2026-12-23

### Added
- **Two more ways to pre-approve `kernel` confinement (Q118).** Besides `--agent-allow-kernel`, the host `settings.json` field `agentAllowKernel: true` persistently pre-approves kernel-level children for every session (option A). And an agent with `confinement: kernel` in its frontmatter implies the author's opt-in to the real process boundary — its steps run at kernel level without an extra dialog (option B). Precedence for `kernel` approval: flag → settings.json → agent frontmatter → UI confirmation dialog (once per session). A headless child without flag/settings/agent-level opt-in still gets a refusal, not a dialog. Pinned by `tests/tool.test.ts` (agent-level opt-in path), `tests/confinement.test.ts` (integration unchanged), and the manual settings.json path.

## [1.1.1] — 2026-12-23

### Changed
- **README wording:** `RunOutcome.confinementLevel` and wake-up tag `[confinement: <level>]` are now named consistently across the Sandbox section. Clarified that on the `pi-confinement:state` bus `level` is always `"none"`/`"policy"`/`"kernel"` — never `"unavailable"`; unavailability is signalled as `probeError`, which the consumer interprets locally. `wrapWithSandboxArgv` fail-closes on `"unavailable"`.
- **`package.json` / `package-lock.json`:** `pi-confinement-core` moved from `file:../pi-confinement-core` to `^0.1.0` in devDependencies (now a real published dependency, not a local link). Peer-dependency metadata reordered for readability.

## [1.1.0] — 2026-12-23

### Added
- **Sandbox integration with `pi-confinement-core` (Q-sandbox).** `src/runner.ts` now wraps every child spawn under the sandbox policy: `wrapWithSandboxArgv(command, args, cwd, env, confinementLevel?)` loads `.pi/sandbox.json` (or `~/.pi/agent/sandbox.json`) via `loadPolicy`, calls `wrapSpawn` (fail-closed — a failed probe throws, never falls back to unsandboxed), and returns `{ argv, env, describe }`. `cliPath: argv[0]`, `args: argv.slice(1)`, `env` are passed to `RpcClient`; `describe` ("none" | "policy" | "srt (fs+net)") flows into `RunOutcome.confinementLevel` and into the wake-up message (`jobReportText` appends `[confinement: <level>]`). `killTree(pid)` kills a process tree (`taskkill /F /T` on Windows, `process.kill(-pid, SIGKILL)` on Unix) for sandboxed children. `pi-confinement-core` is an optional peer dependency (`^0.1.0`, `optional: true`) loaded dynamically; at the default `"none"` level (no config file) it returns `undefined` and the extension runs exactly as before — zero runtime cost, zero new runtime dependency.
- **Per-step/call/agent `confinement` field (Q-confinement).** The `agent` tool accepts a `confinement` parameter ("none" | "policy" | "kernel") at the call level, on each `tasks[]`/`chain[]` step, and in agent frontmatter. Precedence: `step > call > agent > pi-confinement extension level` (symmetric with `model` Q95 and `maxTokens` Q78). The default is the level reported by the `pi-confinement` Pi extension via `pi.events` channel `pi-confinement:state` (or `pi-confinement-core` directly when the extension is not installed). `kernel` requires the new `--agent-allow-kernel` CLI flag; without it a `kernel` request is refused with a message naming the flag. In the main session with a UI the model may instead get a confirmation dialog (once per session, cached in `kernelApproved`). A headless child has no one to ask — it gets the refusal. Pinned by `tests/tool.test.ts` (call-level, step-level, invalid value), `tests/agents.test.ts` (frontmatter parsing), and `tests/wiring.test.ts` (flag registration).
- **`pi-confinement` extension wiring via `pi.events` (F4).** `src/confinement.ts` (`createConfinementIntegration`) detects the separate `pi-confinement` Pi extension at load time via `getAllTools()` (the `confinement_status` tool) and subscribes to its `pi-confinement:state` channel on `pi.events`. `pi-confinement` (`index.ts`) publishes its confinement level (`none`/`policy`/`kernel`; unavailability is signalled as `level: "none"` + `probeError`, never as `level: "unavailable"`) on that channel from `refreshLevel` and from its `on`/`off` commands. Every child run receives the resolved level through `createClient(... confinementLevel)` into `wrapWithSandboxArgv`; `probeError` is treated as `"unavailable"` and fails closed. `pi-agent-brief` also announces sandboxed child lifecycle on channel `pi-agent-brief:sandbox` (`announceSandboxChild`), best-effort. `pi-confinement` is never imported statically — when it is not installed, `isLoaded` is `false`, `level` is `undefined`, and behaviour is unchanged.
- **4 new unit tests** in `tests/runner.test.ts` cover `wrapWithSandboxArgv`: none-level passthrough, policy-level wrap returning argv/env/describe, policy command rejection, and policy env overrides.
- **13 new tests in `tests/confinement.test.ts`** cover the pi-confinement event-bus integration: detection via `getAllTools()`, state event updates, fail-closed on `probeError`, `announceSandboxChild` best-effort emit.
- **7 new tests** cover the `confinement` field: `tests/tool.test.ts` (call-level accept, step-level override, call-level invalid, step-level invalid), `tests/agents.test.ts` (frontmatter `confinement: kernel` parses, `confinement: bad` rejects), `tests/wiring.test.ts` (`--agent-allow-kernel` flag is registered as a string flag).

### Changed
- **`createClient` is now async** and returns `{ client, confinementLevel? }` instead of `ChildClient`; every caller in `src/tool.ts` (`executePlan`) and `src/agent-tool.ts` was updated to destructure the result. All 31 harness scenarios pass unchanged.
- **Terminology unified on `confinement level`** (was `sandbox level`): `RunOutcome.confinementLevel`, `BriefOutcome.confinementLevel`, `BriefJob.confinementLevel`, the `outputSchema` field, and the wake-up tag `[confinement: <level>]`. `sandbox` is kept only for the mechanism: `wrapWithSandboxArgv`, `wrapSpawn`, `killTree`, the `pi-agent-brief:sandbox` event channel.

### Fixed
- **`agent-result` now returns the full digest for completed jobs.** The `settleJob` call for a completed job previously dropped `content: blocks.join("\n\n")`, so `agent-result` returned `done` without `tokens=` in the text. Restored.


## [1.0.12] — 2026-12-21

### Fixed
- **`prepareArguments` repairs bare task texts and malformed JSON arrays (Q116).** Q109 parsed a JSON-string `tasks`/`chain` array, but three deformations still reached validation: a bare list of task texts `["read src","check types"]`, a malformed JSON string `[{task: 'x'}]` (single quotes, unquoted keys), and a lone object `{task:"x"}` (already handled by pi-schema coercion). `normalizeToolArgs` now (1) parses a JSON-string array and converts every plain string element into `{task: "<text>"}`, (2) does the same for an already-array value, and (3) leaves a non-JSON string untouched so validation reports `tasks: expected array, got string`. `skills` keeps its original behavior (JSON-string → array of names only). ~30 LOC in `src/tool.ts`, all parent-side. Pinned by `tests/tool.test.ts` and a `prepareArguments → validation → planBrief` pipeline describe.

## [1.0.11] — 2026-12-21

### Fixed
- **The agent catalog now shows a call the tool accepts (Q115).** The section the model
  reads to learn what it can launch opened with `Agents (pass to agent({agent: ...})):` —
  a call `planBrief` rejects with `exactly one of "task", "tasks" or "chain" is
  required`. It now opens with the three real shapes:
  `agent({task: "..."}) | agent({tasks: [{task: "..."}]}) | agent({chain: [{task: "..."}]})`,
  and the arm-a-skill sentence shows a complete call instead of a fragment. The catalog
  grows 1274 -> 1416 characters (~35 tokens), parent-only, so no child pays it. The shapes
  are exported as `CALL_SHAPES` and every one is fed to `planBrief` by
  `tests/consistency.test.ts`, so an example that is rejected fails a test.
- **A malformed `tasks`/`chain` is named in the call line (Q115).** `renderCallText` fell
  through to single mode whenever `tasks` was not an array, so a model that sent `tasks` as
  a JSON string saw its call rendered as `agent worker ""` — a plausible line that hid the
  defect. It now renders `agent tasks <malformed: string>`, naming the field and the JSON
  type.

## [1.0.10] — 2026-12-21

### Changed
- **The package ships agents only (Q112).** `prompts/implement-and-review.md` and
  `skills/review-checklist/SKILL.md` are removed, along with the `resources_discover`
  handler that bridged them to the host. A prompt template is a workflow opinion and a
  skill is a prompt fragment; both compete with the user's own `.pi/prompts` and
  `.pi/skills`, which the host discovers on its own. The extension still uses them:
  `agent({skills: [...]})` arms any discovered skill by name, and a manual skill still
  needs the user's mention. `reviewer` lost its `skills: [review-checklist]` allowlist and
  now carries `skills: true` like the other two shipped agents.
- **The `agent` tool description no longer names the shipped agents (Q113).** It hardcoded
  `scout`/`worker`/`reviewer` (178 characters, ~45 tokens per request) while the agent
  catalog already lists the real set — including a user's own agents. The static list went
  stale the moment an agent was added or shadowed; the description now points at the
  catalog.

### Fixed
- **A child that stopped without writing a result was reported `ok` (Q114).** A `reviewer`
  child ran 8m26s and 2.19M tokens, ended on a thinking-only message, and the digest was the
  previous turn's preamble — `getLastAssistantText()` skips the empty final message. If the
  last assistant message reports content and that content carries no non-empty text block,
  the status is now `error` and the body names the condition and keeps the fragment. A
  cancelled, timed-out or budget-aborted run keeps its own status and body. A host that
  reports no content at all cannot be judged and stays `ok`.
- **`worker` could delegate again, and the spend was invisible (Q113).** `worker` carries
  `extensions: true`, so its child loaded this extension and registered the `agent` tool.
  The parent sums only the child's `message_end` usage, so a grandchild's tokens never
  reached the envelope, and the child's own session budget started empty. The shipped
  `worker` now carries `disallowed_tools: [agent, agent-result]`; `--exclude-tools` applies
  to extension-registered tools, so the tool is gone from the child.
- **The two read-only agents could read secret files (Q113).** `scout` and `reviewer` were
  read-only by tool list alone, so `read` could open `.env` or `~/.ssh/id_rsa`. Both now
  deny `.env*`, `*.pem` and `id_rsa*` and allow `.env.example` last — the documented
  last-match-wins idiom, at zero prompt cost.

## [1.0.9] — 2026-12-21

### Added
- **A JSON-string array is repaired before validation (Q109).** A model that emits `tasks`
  as a JSON string (`"[{\"task\":\"x\"}]"`) is now parsed by `normalizeToolArgs` in
  `prepareArguments`, which runs before schema validation. Before this, the validator
  rejected the call with `tasks.0: expected object, got string` — a message that indexes
  into the string and names no fix — and `execute` never ran. The public schema stays
  strict: a string that does not parse is left for validation to reject with
  `tasks: expected array, got string`.

### Changed
- **`src/index.ts` is 387 LOC (Q111).** The two tool bodies moved to `src/agent-tool.ts`
  (397) and `src/agent-result-tool.ts` (159), the schemas to `src/schema.ts` (102), the
  wake-up lifecycle to `src/wake.ts` (78), `enforceToolCall` to `permissions.ts` and
  `buildStepEntry` to `ui.ts`. `index.ts` is registration, event handlers, commands and the
  runtime object — the 350-400 LOC target Q104 set. No behaviour change.

### Fixed
- **The widget footer is a session total (Q110).** It summed only the current call's steps,
  so it reset to zero on every call while the persisted budget kept growing. It now starts
  from the durable counter and adds the steps still running, so two concurrent batches
  cannot double count.
- **A finished child's row keeps its position (Q110).** Running rows were rendered first and
  done rows second, so a finished row jumped to the bottom and read as "it vanished". Rows
  now render in start order and only swap `▸` for `✓`.
- **The live token count cannot print `NaN` (Q110).** It used raw `usage.totalTokens` while
  the authoritative counter used `usageTokens()`; a host that omits `totalTokens` now gets
  the same fallback in both places.
- **A cancelled step keeps its tokens (Q110).** `onStepEnd` overwrote the live count with
  `undefined`, dropping the step's spend from its row.

## [1.0.8] — 2026-12-21

### Added
- **The agent catalog lists every armable skill (Q75).** The `agent_catalog` system-prompt
  section now names each non-manual skill with a one-line description (capped at 90
  characters, no file path) and states the rule: arm a skill by name with
  `agent({skills: [...]})` and do not read its file in the main session — the child reads
  it. Before this, the model had to hunt for skills and copied their full text into the
  main context, which is the expensive failure mode the section exists to prevent. Manual
  skills are listed separately and stay armable only when the user's message names them.
- **The catalog is parent-only.** A child process gets no `agent_catalog` section: it does
  not delegate, so the section would only spend tokens per child and tempt nested
  delegation.

### Changed
- **The model can no longer set a budget (Q84).** `maxTokens` and `maxCostUsd` are removed
  from the `agent` tool schema at every level — the call, `tasks[]` and `chain[]`. A live
  run showed the model passing a ceiling on its own, which aborted the first child. Limits
  now come only from `--agent-max-tokens` / `--agent-max-cost-usd` or the agent's
  `max_tokens` / `max_cost_usd` frontmatter. Programmatic callers still reach the same
  fields at runtime.
- **The shared session timer resets per batch.** After a cancel clears every step, the next
  batch starts the clock at zero; a step that joins a batch still running keeps the
  original start, so the figure never jumps mid-batch.
- **Running rows no longer show per-step elapsed time.** Every step in a `tasks[]` call
  starts at the same moment, so the per-row figure was identical and added nothing; done
  rows keep their elapsed time.
- **The model is told to end its turn after starting a job.** The tool description, the
  prompt guidelines and the background return text all say to wait for the digest and not
  narrate progress.

### Fixed
- **A failed step no longer leaks session budget.** The 2 500-token reservation was released
  only after a successful child; a throw from `createClient` or `runChild` skipped the
  release and permanently consumed headroom. It is now released in `finally`.
- **`MAX_JOBS` eviction never drops a running job.** At the cap, the oldest non-running job
  is evicted; when every job is running, the new job is refused instead of orphaning a live
  child.
- **Duplicate step labels are rejected.** Two steps with one label made usage and model
  attribution land on the first match; `planBrief` now refuses a duplicate with the label
  and the field.
- **Child usage is not recorded without a model.** When no model resolved, the record
  carried an empty provider and model; the record is now skipped.
- **`JOB_STATUSES` no longer carries `accepted`.** No job store or durable record can
  produce it, so the output schema and the in-memory store now agree.
- **Dead exports removed from `live.ts`.** `startStepTickerIfNeeded` and `sessionStarted`
  were exported and never used.
- **The harness header names the right count.** It said twenty-two scenarios; there are
  twenty-eight.
- **`tests/fork-verify.test.ts` no longer spells out the personal email** in its test
  description; the assertion is unchanged.

### Docs
- `CONTRIBUTING.md` layer map gains rows for `src/jobs.ts` and `src/live.ts`.
- `README.md` describes the catalog's skill list and the "arm by name, do not read" rule.

## [1.0.7] — 2026-12-21

### Added
- **A finished background job wakes the session with its digest (Q108).** Background mode
  returned a `jobId` and nothing else, so the main session could only learn that a child
  had finished by polling `agent-result`. A live run polled in a loop, spent tokens
  re-checking work nobody asked it to re-check, and blocked the human from typing a new
  request until the loop guard fired. When a job settles, the extension now calls
  `pi.sendMessage` with the digest `agent-result` would return, a header naming the job and
  its duration, and `triggerTurn: true`. The human sees the report in the transcript; the
  model reads it without a tool call. After an abort the digest lands in the context with
  `triggerTurn: false`, so it costs no turn. Jobs that finish together are debounced into
  one message; a cancelled job never wakes.
- **Elapsed time is a first-class figure (Q107).** Every envelope now carries `dur=12s`
  right after the status, `structuredContent.durationMs` carries the milliseconds, and the
  live widget shows elapsed time on running rows too. A run that has been going for two
  minutes looks different from one that started a second ago.

### Changed
- **`agent-result` is no longer the collection path.** Its description now says the model is
  woken automatically and must not poll. The tool stays for programmatic callers, for
  re-reading a digest, and for `cancel: true`.
- **The `agent` tool description and prompt guidelines say "do not poll".** The background
  return text names the wake-up, so the instruction is where the model reads it.

## [1.0.6] — 2026-12-21

### Added
- **`budgetSource` on `structuredContent`.** A call- or step-level `maxTokens`/`maxCostUsd`
  is refused unless the session ceiling (`--agent-max-tokens` / `--agent-max-cost-usd`) or
  the agent's `max_tokens`/`max_cost_usd` frontmatter opts in, so the model cannot
  self-impose a budget the user did not set. `budgetSource` (`call` | `session` | `agent` |
  `none`) records where the effective ceiling came from.

### Changed
- **Synchronous mode is a human decision (Q105).** A live run showed the model passing
  `background: false` on its own, which blocked the main session until five review children
  finished. Background mode was already the default (Q103); the defect was that the model
  could *choose* the blocking mode. `background` is removed from the tool schema, so the
  model cannot request it. Synchronous execution is now opt-in by the human with the
  `--agent-sync` flag: when set, every `agent` call waits for its children; when absent,
  every call is background. `params.background` is still read for tests and codemode, but a
  `false` is honoured only when `--agent-sync` is set.

### Fixed
- **A model-level error is reported as `error`, not `ok`.** A provider failure (e.g. a
  `403 Forbidden`) does not throw: the child exits 0 with an assistant message whose
  `stopReason` is `"error"` and whose content is empty, so `runChild` reported `ok` with
  zero tokens and no digest. `ChildClient` gains an optional `getMessages()`, and `runChild`
  inspects the last assistant message: `stopReason: "error"` becomes `status: "error"` and
  the `errorMessage` becomes the body. Pinned by `tests/runner.test.ts`.
- **A virtual parent model no longer breaks the child (Q106).** With `pi-thinking-shift`
  loaded, the parent runs on the virtual model `auto/effort`. `agent` inherited it verbatim,
  so every child exited with `Error: Unknown provider "auto"` — the child does not load the
  router, and a virtual model is a routing entry, not a provider. `inheritedModel` now
  detects `api: "pi-virtual"` and passes the physical model recorded on the last assistant
  message instead; a physical parent model passes through unchanged.
- **Live token counts update while children run (Q63).** `runChild` now reports each turn's
  usage through `onUsage`, `executePlan` forwards it per step, and the widget redraws the
  running row's token count instead of showing `0` until the step finishes. The session
  total (`sessionSpent`) now includes running steps, not only finished ones.
- **No `undefined` envelope in the result view.** `renderResultText` returns an empty string
  when a result's `label` or `status` is still unknown, and renders `ctx=?` / `session=none`
  instead of `ctx=NaN%` / `session=undefined`.

## [1.0.5] — 2026-12-21

### Changed
- **Subagent progress rendering UX (revises 1.0.3).** Running step rows now also show the
  tokens spent so far (`▸ architecture review (reviewer) · 0 tokens`), so the shared
  session counter (`agent · session N/M tokens`) is visible from the start and individual
  token counts appear per step. Done rows keep final elapsed time with tokens
  (`✓ label · Ns · M tokens`). The `session starting` placeholder is removed — the session
  line always shows tokens.

- **No empty `undefined` envelope.** `renderStepEntryText` returns an empty string when a
  step's `label` or `status` is still unknown, so a block like
  `[undefined undefined tokens=undefined ...]` never appears while children are starting.
  A finished step's block is appended already filled in and renders on its own (Q80).

## [1.0.3] — 2026-12-20

### Changed
- **Subagent progress rendering UX.** Running step rows show only `▸ label (agent)` — no
  live timer or token count until the step finishes (priority: reduce noise when multiple
  workers start together). Done rows show final elapsed time with tokens:
  `✓ label · Ns · M tokens`. The session footer shows total elapsed time alongside tokens
  (`agent · session M tokens · Ts`), and when no step has completed yet it shows
  `session starting` instead of `session 0 tokens`.

### Refactored
- **`src/index.ts` decomposed into `jobs.ts` and `live.ts` (Q104).** Background job store
  moved to `src/jobs.ts` (115 LOC); live step widget moved to `src/live.ts` (225 LOC).
  `src/index.ts` reduced from 986 to 850 LOC and is now pure wiring: register tools and
  commands, wire `pi.on()` handlers, delegate to `jobs.ts` and `live.ts`. No behaviour
  change.

## [1.0.2] — 2026-12-20


Republish after npm rejected `1.0.1` (version already exists in the registry). No code change from `1.0.1`; only the version field in `package.json` was bumped so the package can be published under a new version.


## [1.0.1] — 2026-12-20

Post-1.0.0 fixes from the full re-check of the declared surface.

### Fixed
- **The session ceiling is durable and shared across calls.** The 1.0.0 wiring discarded
  the restored budget, so `--agent-max-tokens`/`--agent-max-cost-usd` acted as a per-call
  limit: a second call started from zero and a session could exceed its ceiling. The
  session counter is now restored on `session_start`, shared by every foreground call and
  background job, and persisted after each call. A second call is clamped to the remaining
  headroom; an over-ceiling session refuses to start (Q32/Q37/Q65).
- **`skills: false` now reaches the child.** The `disabled` plan was computed but never
  forwarded, so the flag was a no-op. `createClient` now takes a `noSkills` argument and
  the child is started with `--no-skills`.
- **`agent-result` returns the envelope, not just the digest text.** A completed job
  carries the same formatted envelope + digest a foreground call returns.

### Changed
- **`extensions` is `true`/`false` only; a list is a load error.** The host exposes no
  extension allowlist flag, so a list could not be enforced and would have been a silent
  no-op. `AgentConfig.extensions` is now a `boolean`.
- **`isolated` is a load error, not a parsed field.** It had no consumer; accepting it
  would have been the silent skip the load contract forbids.
- **`denied` and `refused` removed from the status contract.** `runChild` never emitted
  them and a budget refusal is an `isError` text, not an outcome; keeping them implied a
  status that could not occur. `BriefStatus` is now `ok | timeout | aborted | error`.
- **`agent-result` and the background start declare `agentToolOutputSchema`**, a union of
  the step envelope and the job-status shape (`jobId`, `status` in `accepted | running |
  completed | failed | interrupted | cancelled`), so codemode scripts can validate every
  reply.
- **The write-only conversation store was removed.** No reader existed; the digest is not
  retained in memory (the child's session file holds the conversation).
- **`label` is now in the top-level `agent()` schema** for a single task.
- **Docs brought to 1.0.1**: `README.md`, `SECURITY.md` and `CONTRIBUTING.md` no longer
  describe the 0.8.0 version or the read-only default; the ASCII rule now matches the
  shipped code.
- **Call-level ceilings restored as per-child defaults (Q102 = B)**: `maxTokens` and
  `maxCostUsd` are accepted on the `agent()` call as the per-child default for every step
  (`step > call > agent > global`, symmetric with `model` per Q95). The session ceiling
  (`--agent-max-tokens` / `--agent-max-cost-usd`) remains the total; every child's
  effective ceiling is clamped to the session remainder, so a child can only tighten, never
  exceed it. Pinned by `tests/fork-q102.test.ts.`
- **Background mode is the default (Q103)**: `agent()` returns a `jobId` immediately and
  does not block the main session. Pass `background: false` for synchronous execution. All
  existing synchronous tests now pass `background: false` explicitly. The schema description
  was updated accordingly.

## [1.0.0] — 2026-12-20

### First stable release

The frozen contract Q1-Q72 is complete and pinned by 425 passing tests and 27/27 headless harness scenarios. `npm run typecheck` exits 0. Real-Pi child spawn verified on `kilofree/nvidia/nemotron-3.5-super-vl:free`.

### Added
- **Per-step model selection (Q95, F36).** `model` is accepted on the `agent()` call and on each `tasks[]`/`chain[]` step, as `provider/model-id`. Precedence is `step > call > agent > parent`: a step's own `model` wins, a call-level `model` is the default for every step, an agent's frontmatter `model` beats the parent session, and with none of them the child inherits the parent's model. One `tasks[]` call can therefore fan out to children on different models — a cheap model for exploration, an expensive one for the review — without editing any agent file. This is explicit selection, not routing or fallback: the model is never substituted automatically, so the cost ceiling stays predictable (Q94 rejects fallback for exactly that reason). Pinned by `tests/tool.test.ts`, `tests/runner.test.ts`, `tests/forks.test.ts` and the harness scenario "per-step model (Q95)".

### Changed
- **Version bumped to `1.0.0`** (semver, F18). The contract is frozen; a breaking contract change bumps major.
- **Distribution**: `pi install npm:pi-agent-brief` as primary channel, `pi install git:<url>` as fallback (F2). `package.json` carries `files`, `pi.extensions`, `repository`, `homepage`, `bugs` and the `pi-package` keyword.
- **No git tag and no GitHub release** (Q93). The changelog entry is the release record; the npm publish is done by the human.

## [0.8.0] — 2026-12-20

### Breaking changes
- **Removed `/brief-progress`, `/brief-usage` and `/brief-live` commands.** `/brief-progress` and `/brief-usage` duplicated the Q87 widget/Q79 ticker and the host's `/session` totals. `/brief-live` was hard to read and its unique feature (steering a running child) is niche. `src/live.ts`, `onClient`/`onClientEnd`, and `steer`/`getMessages` on `ChildClient` were removed with them.
- **Removed `max_tokens: 150000` default from shipped agents.** `scout` and `reviewer` no longer carry a per-call token ceiling in their frontmatter. With Q84 (no default ceiling), the field is now opt-in only: set `maxTokens`/`maxCostUsd` on the call or step, or `--brief-max-tokens`/`--brief-max-cost-usd` for the session, when a ceiling is needed.

### Changed
- **Predictive wrap-up + hard abort for the opt-in ceiling (M4).** The wrap-up now fires one turn early (`tokens + 1.2 * thisTurn >= maxTokens`) so the child gets a summary turn, and the hard abort fires at 100% with no grace turn. Measured: overshoot reduced from 136.7% to 101.1%. No behaviour change when no ceiling is set.
- **Caller abort now names its reason.** A run stopped by the caller's abort reports `stopReason: "stopped by the caller"` on the outcome and `[aborted] stopped by the caller` as a second envelope line.

## [0.7.0] — 2026-12-20

### Added
- **The launch view is a widget (Q87).** Q80 gave each finished child its own transcript block, but the launch was still one tool-call line. A `brief-steps` widget now shows one row per child from the moment it starts (`▸ label (agent) · 12s`), a `✓ label · tokens` row when it finishes, and the session total in the header. The ticker starts on the first step and stops itself when none run; the widget is cleared when the call settles, and a background job clears only its own labels. It is a UI surface, not a message, so it costs no context tokens. The three surfaces are deliberate: widget = launch, `brief-step` entry = result, tool result = what the model reads.
- **The parent's totals count the children (Q85).** Each finished child's usage is now recorded with `pi.appendUsage` (kind `subagent`, note = the step label), so the host's footer and `/session` totals include child spend. `appendChildUsage` existed and was tested but was never called from the wiring; it is now called for every completed step, foreground and background. The record is metadata and does not enter the LLM context.
- **`/brief-cancel` (Q85).** Lists the running background jobs and cancels one or all. Cancelling aborts the job's controller, which aborts its children, and records the job as `cancelled`. A foreground run is still stopped with Esc; a background job outlives that signal, so it needed its own command.
- **`/brief-live` shows live token spend (Q85).** The listing reads each running child's `getSessionStats()` before rendering, so the selector shows the tokens spent so far instead of the value from the last finished step.
- **One display block per child (Q80).** A `tasks[]` call used to render as one tool-call block with every envelope concatenated inside it. Each finished step now appends a `brief-step` custom session entry, rendered by a registered entry renderer. The blocks appear live, survive `/resume`, and never enter the LLM context, so four children are four blocks at zero token cost. Each block keeps a 1 000-character preview of the digest; the full text stays in the tool result.
- **The envelope names the overshoot and the budget reason (Q81).** When the grace turn pushes a run past its ceiling, the envelope prints `over=+N` and a second `[budget] ...` line naming the ceiling that fired. `structuredContent` gains `over` and `budgetReason`.
- **`/brief-live`: watch and steer a running child (Q82/Q83).** Lists the live children with elapsed time and token spend; selecting one opens a read-only transcript overlay (`Esc` close, `r` refresh) and an action menu: steer, follow up, abort, or send the child's digest to the main session. The overlay reads the child over RPC and renders in the TUI, so it costs no main-session tokens. "Send to main" is the only action that adds to the main context, and it defaults to an envelope plus a 1 000-character preview; the full digest is a separate choice. The child cannot push into the parent's session, so the parent pulls `getLastAssistantText()` and queues it with `deliverAs: "followUp"`.

### Fixed
- **A checkout entry no longer conflicts with an installed copy (Q88).** Running the checkout with `pi -ne -e ./index.ts` while the package was installed under `~/.pi/agent/npm` made a child fail with `Tool "brief" conflicts with <checkout>`: the child discovered the installed copy and the host rejected the duplicate tool and flags. `isCheckoutEntry` detects a checkout (not under the agent dir or `cwd/.pi/extensions`) and the child is started with `-ne` plus the explicit `--extension`. Installed and project-install cases keep `extensions: true` and are discovered at the same path, so the host's path-based conflict check does not fire. Verified by a full-extension run: the parent called `brief` with two tasks while the package was installed, both children returned, and the session held 2 `brief-step` and 2 `usage` entries.
- **Compaction spend is counted (Q86).** The host auto-compacts when a child reaches the model's context window and continues on a compacted context. The spend counter already kept accumulating across it (`call.tokens` and the session counter are never reset by compaction; `ctx=` drops because that is the context fill, not the spend). The gap was the summarisation call itself: the host emits `compaction_end` with `result.usage`, not a `message_end`, so the envelope undercounted by the compaction cost. `runChild` now reads `compaction_end` too and feeds the same accumulators; an aborted compaction has no usage and is ignored.

### Changed
- **No default ceiling (Q84).** `maxTokens`/`maxCostUsd` are now opt-in. The default per-call ceiling (150 000) and per-session ceiling (1 000 000) are gone: a run is bounded by what you set, by the model's context window, and by your abort. This is for work that legitimately needs more than any fixed default, such as reviewing a giant project. The mechanism is unchanged: set `maxTokens` on the call or a step, or `--brief-max-tokens` for the session, and the ceiling is enforced exactly as before. The envelope prints `tokens=N` (no `/max`) and `structuredContent.maxTokens` is `null` when a run is unlimited. `--brief-max-tokens` defaults to unlimited; `/brief-usage` and `/brief-progress` say "no ceiling".
- The `maxTokens` description now says it is a **per-child** ceiling, not a total for the call. Every step gets that much; the session ceiling (`--brief-max-tokens`) is the total.
- The README's budget section documents the grace-turn overshoot and recommends a ceiling that leaves room for at least two turns.

## [0.6.0] — 2026-12-20

### Added
- **Per-child budget isolation (Q78).** A `tasks[]`/`chain[]` step may carry its own `maxTokens`/`maxCostUsd`, giving each child its own isolated ceiling. The session budget now reserves only the child fixed cost (2 500 tokens) per concurrent step instead of the full per-call ceiling, so 4 children can start simultaneously with only 10 000 reserved. Each child is independently capped at its own ceiling by `runChild`.
- **Per-agent result separation.** Each step's envelope is returned separately in `steps[]` on `structuredContent`, so the model can see which agent produced what.
- **`/brief-progress` command.** Shows active background jobs and `tasks[]` steps with their token spend and elapsed time, so the human can see how many agents are working and how much context they have consumed.

### Changed
- Session budget reservation: from reserving the full per-call ceiling per step to reserving only `CHILD_FIXED_COST_TOKENS`, enabling true parallel child execution without siblings blocking each other.

## [0.5.0] — 2026-12-20

### Fixed
- **A run is no longer cut off after 60 seconds.** `runChild` called `RpcClient.waitForIdle()`
  with no argument, and the host's default is 60 000 ms — and it *rejects* when it fires. The
  host's default was therefore the real ceiling, and it failed the wrong way: the run was
  reported as `error` rather than `timeout`, `getSessionStats()` was never reached, so
  `sessionFile` was lost and `resume` had nothing to point at. Measured before: four parallel
  children started at 23:19:38 and all four were recorded at 23:20:38 (60.46 s), 27 524 to
  151 939 tokens each, `session=none`; three solo retries repeated it at 60.44 s, 60.92 s and
  60.77 s. `waitForIdle` now receives the largest delay `setTimeout` accepts, so the host
  timer cannot fire and `brief` owns the policy (Q76).
- `sessionFile` is now reported for every outcome, including a failed, cancelled or
  timed-out run: the stats are read before the child is stopped instead of only on the happy
  path (Q27, Q76).

### Added
- **The caller's abort stops the child.** `brief` forwards the tool call's `AbortSignal` to
  every child, and a `chain` starts no further step once it fires. With no default time
  ceiling this is the stop. Measured after, on
  `kilofree/nvidia/nemotron-3.5-super-vl:free`: a child that worked 79 s returned `ok` with
  11 564 tokens and its session path; the same child aborted at 8 s returned `aborted` in
  8 s with its session path (Q76).
- `brief-result({ jobId, cancel: true })` stops a running background job. Its children are
  aborted and the job is reported as `cancelled`; it does not come back as `completed` when
  the last child returns. A background job is deliberately not tied to the tool call's
  signal, because it outlives that call (Q77).

### Changed
- `timeoutMs` has no default. A run is bounded by its token and cost ceilings, not by a
  clock; pass `timeoutMs` when you want a deadline (Q76).

## [0.4.0] — 2026-12-20

### Added
- `resume` now works with `tasks[]` and `chain[]`: pair the session path with
  `resumedStepIndex` (default `0`) to name which step it belongs to. Steps before it are
  skipped, the step at it reopens the session, and steps after it start fresh (Q74).
- The model sees a `brief_catalog` system-prompt section listing every discovered agent
  (name, description, tools, default skills) and the line that connects Pi's native
  `<skills>` list to `brief({skills: [...]})`. It is injected through `before_agent_start`
  and diffed by Pi, so an unchanged catalog costs nothing after the first turn (Q75).

## [0.3.0] — 2026-12-19

### Fixed
- `extensions: false` in an agent's frontmatter now reaches the child as `-ne`. The field was
  parsed and validated since Q45 but never applied, so the child discovered every installed
  extension; with the same package also installed, the child exited 1 with
  `Tool "brief" conflicts with ...`. Found by a real run, fixed in `buildArgs`.
- The session ceiling could be breached by `tasks[]` concurrency: every step checked the
  ceiling against tokens *spent*, and a concurrent step reports usage only on `message_end`,
  so four lanes passed the same pre-check. Measured before: a 200 000 ceiling with four
  steps at the 150 000 per-call ceiling spent **600 000 — 3x the ceiling**. Each step now
  reserves its per-call ceiling, clamped to what is left, and the ceiling is checked against
  spent + reserved (Q70).
- A step no longer starts when the remaining session budget is below the measured child
  fixed cost (1 900–2 500 tokens): it is refused before a child is spawned, instead of
  spending and aborting afterwards (Q70).

### Added
- `left=` on the envelope and `sessionRemaining` on `structuredContent`: the session
  headroom after each run, so the model can decide whether to start more work without a
  second call (Q71).
- `/brief-usage`: session total, headroom and a per-label breakdown, read from the durable
  run records so it survives compaction and a restart (Q71).
- Background jobs leave a durable record: after a restart `brief-result` reports a job that
  was running as `interrupted`, and a job that had completed with its metadata and `session`
  path. The digest itself is not persisted — the child's session file holds the conversation
  (Q72).

### Changed
- `maxTokens` in the envelope is the *effective* per-call ceiling. When the session has less
  left than the per-call ceiling, it is clamped to what remains, and the envelope shows the
  clamped number rather than the requested one.
- The USD ceiling is still enforced on spent cost only, so it remains soft under `tasks[]`
  concurrency; this is documented as a guarantee boundary rather than hidden (Q70).

## [0.2.2] — 2026-12-19

### Added
- Per-step `skills` (Q67): a `tasks[]`/`chain[]` step may carry its own `skills: [name]` list;
  the effective set is the union of agent, call-level and step-level skills, computed through
  `planSkills`. Manual skills still require a user mention (Q14).
- `context` parameter (Q68): call-scoped text prepended to the child prompt (task scope,
  check command, known facts). Distinct from `AGENTS.md`, which Pi injects automatically.
- Background mode (Q69): `brief(background: true)` returns a `jobId` immediately without
  blocking the parent turn; `brief-result` collects the digest when ready, reports
  `running` mid-flight, and drops completed/failed jobs from memory after collection.
  At most 1000 jobs are held in memory.

### Fixed
- Tool name `brief:result` rejected by some providers (colons not allowed in function
  names); renamed to `brief-result` (only `a-z`, `A-Z`, `0-9`, `_`, `-` allowed).

## [0.2.0] — 2026-12-19

### Added
- `writes` on a `tasks[]`/`chain[]` step: `false` opts a step out of writer serialization, so a `worker` task that only reads runs in parallel. The default is unchanged — an agent with no tool restriction is still a writer.
- `resume`: a session path from a previous run is reopened instead of starting fresh. Valid only with `task`; the session budget stays shared and the per-call budget is new.
- Per-step progress: each completed step is reported through the host's update channel, so the call line fills in while the call runs.
- `steps` on `structuredContent` for `tasks[]` and `chain[]`: every step's envelope, with the last step repeated on top for backward compatibility.

### Changed
- The call line names the steps and marks the serialized ones: `brief tasks 3: doc-audit*, arch-review, review (* = serialized)`.

### Fixed
- A failed writer spawn no longer poisons the writer lock for later steps: the lock stores a settled promise, so one `createClient` failure cannot block every subsequent writer.
- `writes` on a `chain` step is rejected instead of silently ignored; `chain` is sequential by definition.
- A throwing progress callback no longer fails the delegation; the step's result is returned intact.

### Tests
- `tests/forks.test.ts` pins ten decisions from a real-task run; three of them (F25, F27, F31) now assert the implemented behaviour.
- `tests/consistency.test.ts` pins the two intentional mirrors: the text envelope against the TUI header, and the call-line writer marker against `isWriterStep`.
- Harness: 19 scenarios, including `writes: false` concurrency, the progress callback and resuming a saved session.

## [0.1.1] — 2026-12-19

### Fixed
- A published install could not spawn a child: `resolveHostCliPath` found the host package only when it was a sibling dependency, which it is not for an extension installed under `~/.pi/agent/npm`. It now falls back to the running entry (`process.argv[1]`) when that entry is the host CLI or the managed launcher. Found by installing the published `0.1.0` and calling `brief`.

## [0.1.0] — 2026-12-19

First release. One tool, `brief`, with modes `single` (`task`), `tasks[]` and `chain[]`.

### Release notes
- Version `0.1.0`, not `1.0.0`: the contract is frozen and covered by 248 unit tests and 16 harness scenarios, and the real child spawn is now verified (two manual runs, `status=ok`, 2 229 and 2 219 tokens, `$0.0000` on a free model). `1.0.0` follows the next release.
- Child CLI path is resolved from the installed host package, so a child spawns from any working directory instead of failing with `MODULE_NOT_FOUND`.
- A child inherits the parent session's model and thinking level when the agent sets neither; `thinking` now reaches the child as `--thinking`, and `max` is an accepted level.
- Peer dependencies are pinned to `>=1.10.0 <2` (`typebox >=1.3.27 <2`), so a host major bump fails loudly instead of breaking silently.
- `SECURITY.md` states the threat model and the trust boundary; `CONTRIBUTING.md` carries the layer map and the test policy.
- CI runs typecheck, the unit suite and the harness on Node 22 and 26.

### Features
- `brief` tool: delegate a task to an isolated Pi session and get a bounded digest back
- Three modes, exactly one per call: `task`, `tasks` (up to 8 steps, 4 concurrent by default, `brief-max-concurrent` up to 8), `chain` (sequential, each sees the previous output)
- Three package-bundled agents (`scout`, `worker`, `reviewer`) discovered as the lowest-precedence source; project and global agents shadow same-named shipped ones
- `/implement-and-review` prompt template and `review-checklist` skill shipped and handed to the host via `resources_discover`
- `temperature`/`seed` frontmatter forced on the child's provider payload via `before_provider_request`
- Writer serialization in `tasks[]`: steps that can write are serialized, read-only steps keep full concurrency
- Per-call and per-session budget ceilings; tokens always enforced, USD enforced only when the provider reports cost
- Inclusive ceiling with one grace turn: `wrap-up` on the crossing turn, `abort` one turn later
- Session budget exhaustion refuses to start, naming the figure and the flag (`brief-max-tokens`, `brief-max-cost-usd`)
- Permission rules in agent frontmatter: last-match-wins, `realpath`-canonicalized paths, hand-rolled glob matcher (`*`, `**`, `?`), no match means allow, `effect: ask` is a load error
- Quote-aware command patterns: `git *` matches `git commit -m "fix; typo"` but not `git push; evil` or `git push && rm`
- Skills: `true` (native loader hints), `[name]` (arm by name, injects a read line), `false` (disabled); per-call list unions with agent defaults; manual skills require a user mention
- `/agents` command lists available agents; in-memory conversation retention (last 20 runs)
- `outputSchema` on the tool so codemode scripts can branch on `status`
- Child spend added to parent totals via `pi.appendUsage`; durable records via `pi.appendEntry`

### Guarantee boundaries (documented, not hidden)
- Provider sampling varies even at `temperature: 0`
- Wall-clock timeout depends on machine speed
- Grace-turn overshoot: the turn that crosses the ceiling varies in cost
- Provider model updates are outside our control
- `maxCostUsd` with no reported cost degrades to tokens; the report says so

### Out of v1
Background mode, widget, `steer`, workflow engine, fan-out over a list, iterate-until-criterion, worktree management, nested delegation, model fallback chains, benchmark-informed model selection, `resume` viewer.

### Notes
- `.dev/`, `AGENTS.md` and the decision log are local-only and gitignored; the public tree ships code, the shipped resources (`agents/`, `prompts/`, `skills/`), `README.md`, `CHANGELOG.md`, `SECURITY.md`, `CONTRIBUTING.md` and `LICENSE` only.
- The three shipped agents are the baseline: `brief` works out of the box, and project or global agents shadow same-named shipped ones.
