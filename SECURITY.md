# Security

## Supported versions

`pi-agent-brief` is pre-1.0 (`0.2.0`). Only the latest published version is supported.

## Reporting a vulnerability

Do not open a public issue. Email `tribebia@gmail.com` with the version, the agent
definition or tool call that triggers it, and what an attacker gains. You will get an
answer within seven days. If the report is valid, a fix ships before the details are
published.

## Threat model

The extension spawns a child Pi process with the same OS permissions as the user who
started the parent. **It is not a sandbox.** A child can read and write anything the
user can, and so can any extension loaded into it.

What the extension does to constrain a child:

- **Tool allowlist.** `tools:` in agent frontmatter becomes `--tools`; an empty list
  becomes `--no-tools`; `disallowed_tools:` becomes `--exclude-tools`. This is the
  coarse filter, applied by the host before the child starts.
- **Permission rules.** `permissions:` in agent frontmatter is evaluated in the child's
  `tool_call` hook for paths and commands. Last matching rule wins; no matching rule
  means allow; `effect: ask` is a load error because a headless child has no one to ask.
- **Rules cross as a temp file plus `PI_AGENT_BRIEF_RULES`.** A variable that is set but
  unreadable is a load error, never "no rules" - silently dropping the rules is the
  worst possible failure for a permission system.
- **The child loads this package's enforcement code** through `--extension <entry>`, so
  the rules are checked wherever the package is installed, not only when it is global.
- **Paths are canonicalized with `realpath`** before matching, so a symlink cannot
  bypass a directory rule. A path that does not exist yet resolves its deepest existing
  ancestor and appends the rest.
- **Unknown frontmatter fields are a load error**, never ignored. A typo in a security
  field fails the load instead of silently disabling the rule.

What the extension does **not** do:

- No kernel sandbox (Seatbelt on macOS, Bubblewrap on Linux). A child that is allowed to
  run `bash` can run anything the user can.
- No confinement of `pi.exec`, MCP servers, or third-party extension code inside the
  child.
- No network isolation.
- No protection from a malicious agent definition. Agent `.md` files are code: they
  choose tools, permissions and the system prompt. Load them only from repositories you
  trust.

## Cost

There is no default token or USD ceiling (Q84). A run is bounded by what the caller sets,
by the model's context window, and by the caller's abort. A runaway child can spend real
money before it finishes. Set `maxTokens`/`maxCostUsd` on the call or a step, or
`--brief-max-tokens`/`--brief-max-cost-usd` for the session, when that matters. The abort
path (Esc) stops the child and preserves its session file for `resume`.

## Trust boundary

The parent's `--tools` list and the agent's `permissions` are a filter, not a jail. A
rule set that allows `bash` without a command pattern allows every command. The shipped
agents are read-only by default; a custom agent that grants `write`, `edit` or `bash`
inherits the user's full filesystem access.

`resume` reopens a session file: the rules are re-applied for the new agent, but the
restored conversation may contain results produced under a different agent's rules.

The live view (`/brief-live`) lets the human send a message to a running child (`steer`,
`follow up`) and pull its digest into the main session. It does not bypass the child's
permission rules: a message is a prompt, and every tool the child then calls is still
checked by the same `tool_call` hook. It also cannot make the child do anything the rules
deny.

## Known dependency findings

`npm audit` reports 3 findings (1 low, 2 moderate) in `minimatch@11.0.9` and
`semver@7.8.5`. Both are transitive dependencies of
`@earendil-works/pi-coding-agent@1.10.0`, not of this package. `npm audit fix --force`
would downgrade the host SDK to `1.7.0`, which is a breaking change against the type
definitions this package is written for. The findings are accepted and tracked; they are
re-checked on every host SDK bump.
