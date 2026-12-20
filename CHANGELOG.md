# Changelog

All notable changes to `pi-agent-brief` are documented here.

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
