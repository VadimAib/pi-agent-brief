# Changelog

All notable changes to `pi-agent-brief` are documented here.

## [0.0.0] — 2026-12-19

Initial release. One tool, `brief`, with modes `single` (`task`), `tasks[]` and `chain[]`.

### Features
- `brief` tool: delegate a task to an isolated Pi session and get a bounded digest back
- Three modes, exactly one per call: `task`, `tasks` (up to 8 steps, 4 concurrent), `chain` (sequential, each sees the previous output)
- Per-call and per-session budget ceilings; tokens always enforced, USD enforced only when the provider reports cost
- Inclusive ceiling with one grace turn: `wrap-up` on the crossing turn, `abort` one turn later
- Session budget exhaustion refuses to start, naming the figure and the flag (`brief-max-tokens`, `brief-max-cost-usd`)
- Permission rules in agent frontmatter: last-match-wins, `realpath`-canonicalized paths, hand-rolled glob matcher (`*`, `**`, `?`), no match means allow, `effect: ask` is a load error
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
- `.dev/`, `AGENTS.md` and the decision log are local-only and gitignored; the public tree ships code, `README.md`, `CHANGELOG.md` and `LICENSE` only.
- No agent definitions ship yet: `brief` fails with `unknown agent "worker"` until agents exist in `.pi/agents/` or the global agent directory.

*Last updated: 2026-12-19, version 0.0.0.*
