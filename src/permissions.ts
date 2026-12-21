/**
 * permissions.ts — the permission rule model, its evaluation, and path canonicalization.
 *
 * Pure except for `realpath`: no process, no clock, no network. The one I/O is
 * `realpathSync`, and it is the point of the module — a rule matched against a lexical
 * path is decorative, because a symlink walks around it.
 *
 * Model (`README.md` "Permissions model"):
 *
 *   - A rule is `{ action, resource, effect }`. `action` is a tool name, `resource` is a
 *     path or a command line, `effect` is `allow` or `deny`.
 *   - Last matching rule wins, so "deny everything, allow exceptions" is written top-down.
 *   - No matching rule means allow. The model is a filter layered on the parent's
 *     `--tools` list, not a whitelist; a whitelist is a leading catch-all deny.
 *   - `effect: ask` is a load error: a headless child has no one to ask.
 *
 * Glob semantics are defined here rather than inherited from a library (decision Q40):
 *
 *   `*`   any run of characters inside one path segment, including none. It matches a
 *         leading dot, so `*` covers `.env`.
 *   `?`   exactly one character inside one path segment.
 *   `**`  zero or more whole path segments. `src/**` matches `src`, `src/a` and `src/a/b`;
 *         a pattern of `a`, `**`, `b` matches `a/b` and `a/x/y/b`.
 *   `[`, `]`, `{`, `}` are literal. No brace expansion, no character class.
 *
 * A pattern with no `/` matches the base name at any depth — that is what makes
 * `resource: "*"` a catch-all. A pattern with a `/` is anchored at `cwd` unless it is
 * absolute. Patterns are written with `/` on every platform.
 *
 * Command patterns match the whole command line, anchored: `git *` matches `git push`
 * but not `sudo git push`. Inside a command pattern `/` is an ordinary character and
 * `**` means the same as `*`.
 */

import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, sep } from "node:path";

export type PermissionEffect = "allow" | "deny";

export interface PermissionRule {
  action: string;
  resource: string;
  effect: PermissionEffect;
}

/** How a resource is matched: a filesystem path, or a command line. */
export type ResourceKind = "path" | "command";

export interface PermissionRequest {
  /** Tool name, e.g. `read`, `bash`, `mcp__github__search`. */
  action: string;
  /** The path or command line the tool wants to touch. */
  resource: string;
  kind: ResourceKind;
  /** Absolute working directory. Relative paths and patterns resolve against it. */
  cwd: string;
}

export interface PermissionDecision {
  effect: PermissionEffect;
  /** The rule that decided, or `undefined` when no rule matched (the default allow). */
  rule?: PermissionRule;
  /** Index of the deciding rule in the array passed to `evaluatePermission`. */
  ruleIndex?: number;
  /** The canonical resource that was actually matched, for the audit trail. */
  resource: string;
}

/** Every field a rule accepts. Anything else is a load error, as for agent frontmatter. */
const RULE_FIELDS: ReadonlySet<string> = new Set(["action", "resource", "effect"]);

/** `\` is a separator on Windows and an ordinary character elsewhere. */
const PATH_SEPARATORS = sep === "/" ? "/" : /[\\/]/;

const REGEXP_SPECIALS = /[.*+?^${}()|[\]\\]/g;

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/**
 * Validate the `permissions` array from agent frontmatter.
 *
 * Returns the rules in their authored order, or a one-line reason the array was
 * rejected. Order is the whole point of the model, so it is never sorted.
 */
export function parsePermissionRules(value: unknown): PermissionRule[] | string {
  if (!Array.isArray(value)) return `"permissions" must be an array`;

  const rules: PermissionRule[] = [];
  for (const [index, raw] of value.entries()) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      return `permissions[${index}] must be an object`;
    }
    const rule = raw as Record<string, unknown>;
    for (const key of Object.keys(rule)) {
      if (!RULE_FIELDS.has(key)) return `permissions[${index}] has unknown field "${key}"`;
    }
    const action = nonEmpty(rule.action);
    const resource = nonEmpty(rule.resource);
    const effect = nonEmpty(rule.effect);
    if (action === undefined) return `permissions[${index}].action must be a non-empty string`;
    if (resource === undefined) return `permissions[${index}].resource must be a non-empty string`;
    if (effect === "ask") {
      return `permissions[${index}].effect "ask" is not supported in subagents; use "allow" or "deny"`;
    }
    if (effect !== "allow" && effect !== "deny") {
      return `permissions[${index}].effect must be "allow" or "deny"`;
    }
    rules.push({ action, resource, effect });
  }
  return rules;
}

/**
 * Resolve `input` against `cwd` and canonicalize it with `realpath`.
 *
 * A path that does not exist yet — the target of a `write` — has no `realpath`, so the
 * deepest existing ancestor is canonicalized and the rest is appended. That keeps a
 * symlinked parent directory from hiding a new file behind a different name.
 */
export function canonicalizePath(input: string, cwd: string): string {
  return realpathDeep(isAbsolute(input) ? input : joinUnnormalized(cwd, input));
}

/**
 * Concatenate without normalizing. `join()` collapses `..` lexically, which is wrong when
 * a symlink sits in front of it: on POSIX `/a/link/../b` is `/x/b`, not `/a/b`.
 * `realpathDeep` resolves `..` only after the parent is real. Windows collapses `..`
 * lexically in the kernel anyway, so there the two agree and this costs nothing.
 */
function joinUnnormalized(cwd: string, input: string): string {
  return cwd.endsWith(sep) ? cwd + input : cwd + sep + input;
}

function realpathDeep(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    const parent = dirname(target);
    if (parent === target) return target;
    return join(realpathDeep(parent), basename(target));
  }
}

/** Split a canonical path on the platform separator. Empty segments are dropped. */
function pathSegments(value: string): string[] {
  return value.split(PATH_SEPARATORS).filter((part) => part !== "");
}

/** Split a pattern on `/`. A backslash is treated as a separator too, for Windows habits. */
function patternSegments(pattern: string): string[] {
  return pattern.replace(/\\/g, "/").split("/").filter((part) => part !== "");
}

function escapeLiteral(char: string): string {
  return char.replace(REGEXP_SPECIALS, "\\$&");
}

/** One path segment: `*` and `?` never cross a separator. */
function segmentRegExp(pattern: string): RegExp {
  let source = "";
  for (const char of pattern) {
    if (char === "*") source += "[^/\\\\]*";
    else if (char === "?") source += "[^/\\\\]";
    else source += escapeLiteral(char);
  }
  return new RegExp(`^${source}$`);
}

/**
 * Build a regex for matching a command line against a command pattern.
 *
 * Quote-aware: outside quotes, `*` matches any run of non-separator characters
 * or a quoted string (`"..."` or `'...'`), so `;` inside quotes is allowed but
 * `;` outside quotes ends the match. Inside quotes, `*` matches anything.
 *
 * Command separators outside quotes: `;`, `&`, `|`, `$`, `(`, `)`, backtick,
 * newline, `"`, `'`, `\`. A pattern of `git *` matches `git push` and
 * `git commit -m "fix; typo"`, but not `git push; evil` or `git push && rm`.
 */
function commandRegExp(pattern: string): RegExp {
  let source = "^";
  let inSingle = false;
  let inDouble = false;

  for (const char of pattern) {
    if (inSingle) {
      if (char === "'") {
        inSingle = false;
        source += "'";
      } else {
        source += escapeLiteral(char);
      }
    } else if (inDouble) {
      if (char === '"') {
        inDouble = false;
        source += '"';
      } else if (char === "*") {
        source += "[\\s\\S]*?";
      } else if (char === "?") {
        source += "[\\s\\S]";
      } else {
        source += escapeLiteral(char);
      }
    } else {
      if (char === "'") {
        inSingle = true;
        source += "'";
      } else if (char === '"') {
        inDouble = true;
        source += '"';
      } else if (char === "*") {
        source += "(?:[^;|&$()\\n`\"'\\\\]|\"[^\"]*\"|'[^']*')*";
      } else if (char === "?") {
        source += "[^;|&$()\\n`\"'\\\\]";
      } else {
        source += escapeLiteral(char);
      }
    }
  }

  source += "$";
  return new RegExp(source);
}

/**
 * Segment matching with `**` as "zero or more whole segments".
 *
 * `seen` memoizes states that were fully explored and failed. `pi` strictly increases
 * down the recursion, so a state cannot repeat on the stack and the memo is sound; it
 * turns a pattern of many `**` segments from exponential into linear.
 */
function matchSegments(pattern: readonly string[], path: readonly string[]): boolean {
  const compiled = pattern.map((part) => (part === "**" ? null : segmentRegExp(part)));
  const seen = new Set<number>();
  const width = path.length + 1;

  function walk(pi: number, si: number): boolean {
    const key = pi * width + si;
    if (seen.has(key)) return false;
    seen.add(key);

    while (pi < pattern.length) {
      if (pattern[pi] === "**") {
        let next = pi + 1;
        while (next < pattern.length && pattern[next] === "**") next += 1;
        if (next === pattern.length) return true;
        for (let skip = si; skip <= path.length; skip += 1) {
          if (walk(next, skip)) return true;
        }
        return false;
      }
      if (si >= path.length) return false;
      if (!compiled[pi]!.test(path[si]!)) return false;
      pi += 1;
      si += 1;
    }
    return si === path.length;
  }

  return walk(0, 0);
}

/**
 * Canonicalize the literal prefix of a pattern, so a symlinked directory in a rule
 * resolves the same way the resource does. The wildcard tail is left untouched.
 */
function canonicalizePattern(pattern: string, cwd: string): string {
  const parts = pattern.replace(/\\/g, "/").split("/");
  const firstWildcard = parts.findIndex((part) => part.includes("*") || part.includes("?"));
  if (firstWildcard === -1) return canonicalizePath(pattern, cwd);
  if (firstWildcard === 0) return pattern;
  const prefix = parts.slice(0, firstWildcard).join("/");
  const tail = parts.slice(firstWildcard).join("/");
  return `${canonicalizePath(prefix, cwd)}/${tail}`;
}

/**
 * Match a `resource` pattern against an already-canonical path.
 *
 * `canonicalCwd` must be canonical too, otherwise the anchoring prefix and the path
 * disagree whenever the project directory is reached through a symlink.
 */
export function matchPathPattern(
  pattern: string,
  canonicalPath: string,
  canonicalCwd: string,
): boolean {
  if (!pattern.includes("/") && !pattern.includes("\\")) {
    return segmentRegExp(pattern).test(basename(canonicalPath));
  }
  const absolute = isAbsolute(pattern) ? pattern : join(canonicalCwd, pattern);
  return matchSegments(patternSegments(canonicalizePattern(absolute, canonicalCwd)), pathSegments(canonicalPath));
}

/** Match a `resource` pattern against a command line. Anchored at both ends. */
export function matchCommandPattern(pattern: string, command: string): boolean {
  return commandRegExp(pattern).test(command);
}

/**
 * Evaluate the rules against one request. Last matching rule wins; no match means allow.
 *
 * The returned `resource` is the canonical one, so a caller that logs a denial records
 * the path that was actually touched rather than the one the model typed.
 */
export function evaluatePermission(
  rules: readonly PermissionRule[],
  request: PermissionRequest,
): PermissionDecision {
  const isPath = request.kind === "path";
  const resource = isPath ? canonicalizePath(request.resource, request.cwd) : request.resource;
  const canonicalCwd = isPath ? canonicalizePath(request.cwd, request.cwd) : request.cwd;

  let decision: PermissionDecision = { effect: "allow", resource };

  for (const [index, rule] of rules.entries()) {
    if (!segmentRegExp(rule.action).test(request.action)) continue;
    const matched = isPath
      ? matchPathPattern(rule.resource, resource, canonicalCwd)
      : matchCommandPattern(rule.resource, resource);
    if (!matched) continue;
    decision = { effect: rule.effect, rule, ruleIndex: index, resource };
  }

  return decision;
}

/**
 * One line for the `tool_call` block reason or the audit record. Names the rule that
 * decided, because "permission denied" without the rule is unactionable.
 */
export function describeDecision(
  decision: PermissionDecision,
  request: PermissionRequest,
): string {
  const target = decision.resource;
  if (decision.rule === undefined) {
    return `allowed ${request.action} on ${target}: no rule matched`;
  }
  const verdict = decision.effect === "deny" ? "denied" : "allowed";
  const { action, resource } = decision.rule;
  return `${verdict} ${request.action} on ${target} by permissions[${decision.ruleIndex}] {action: "${action}", resource: "${resource}"}`;
}

/**
 * The `tool_call` hook's decision, extracted from `index.ts` (Q104/Q111).
 *
 * Returns a block reason when the call must be stopped, or `undefined` to let it through.
 * A set-but-unusable rules file blocks everything: silently running with no rules would be
 * a permission bypass, which is the worst possible failure for this module.
 */
export function enforceToolCall(
  rules: readonly PermissionRule[],
  rulesError: string | undefined,
  event: { toolName: string; input: unknown },
  cwd: string,
): { block: true; reason: string } | undefined {
  if (rulesError !== undefined) {
    return { block: true, reason: `permission rules are unusable: ${rulesError}` };
  }
  if (rules.length === 0) return undefined;

  const input =
    typeof event.input === "object" && event.input !== null
      ? (event.input as Record<string, unknown>)
      : {};
  const path = typeof input.path === "string" ? input.path : undefined;
  const command = typeof input.command === "string" ? input.command : undefined;
  const resource = path ?? command;
  if (resource === undefined) return undefined;

  const request: PermissionRequest = {
    action: event.toolName,
    resource,
    kind: path !== undefined ? "path" : "command",
    cwd,
  };
  const decision = evaluatePermission(rules, request);
  if (decision.effect !== "deny") return undefined;
  return { block: true, reason: describeDecision(decision, request) };
}
