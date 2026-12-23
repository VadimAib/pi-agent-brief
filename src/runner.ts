/**
 * runner.ts — the only module allowed to touch `RpcClient` or a child process.
 *
 * Everything here is about one child run: build the CLI arguments, hand the permission
 * rules across the process boundary, spawn, prompt, accumulate usage, stop on the budget,
 * and come back with exact numbers. Nothing here formats output or validates a mode.
 *
 * Two decisions are recorded here rather than in the spec:
 *
 *   - **A session file, not `--no-session`** (Q42). `resume` after a timeout (Q27) and the
 *     envelope's session path (Q28) both need a file to point at. The cost is files
 *     accumulating under the session directory, which is the cheaper loss.
 *   - **Rules cross as a temp file plus an environment variable** (Q43). A file is
 *     inspectable after a crash and cannot hit an argument-length limit; the variable
 *     carries only the path. A variable that is set but unreadable is an error, never
 *     "no rules" — silently dropping the rules would be the worst possible failure.
 */

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { RpcClient, getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AgentConfig, ThinkingLevel } from "./agents.ts";
import type { SandboxPolicy } from "pi-confinement-core";
import type { ConfinementLevel } from "./confinement.ts";
import { emptyBudget, recordUsage, addUsage, type BudgetScope, type BudgetState, type UsageTotals } from "./budget.ts";
import { parsePermissionRules, type PermissionRule } from "./permissions.ts";
import type { BriefStatus } from "./result.ts";

export const RULES_ENV = "PI_AGENT_BRIEF_RULES";
export const RULES_FILE = "rules.json";
export const RULES_VERSION = 1;

/**
 * True when a path is a Pi entry point: the host CLI inside its package, or the managed
 * launcher that execs it. Rejects an unrelated `process.argv[1]` such as a test runner.
 */
export function looksLikePiEntry(path: string): boolean {
  return /(?:^|[\\/])pi-coding-agent[\\/]|pi-launcher\.(?:c|m)?js$/.test(path);
}

/**
 * Absolute path to the host CLI entry, so a child spawned from any cwd can start.
 *
 * `RpcClient` defaults `cliPath` to the relative string `"dist/cli.js"`, which resolves
 * against the child's cwd. A parent started from a project directory therefore spawns
 * `node <project>/dist/cli.js` and dies with `MODULE_NOT_FOUND` (found by the real-Pi
 * smoke run, Q55).
 *
 * Two sources, in order:
 *   1. the installed package's declared `bin.pi`, when the host is a sibling dependency
 *      (a checkout, or a project that installs the host itself);
 *   2. the running entry, when it is the host CLI or the managed launcher. An extension
 *      installed under `~/.pi/agent/npm` cannot resolve the host package, so this is the
 *      only pointer left (found by installing the published 0.1.0).
 */
export function resolveHostCliPath(
  argv1: string | undefined = process.argv[1],
  resolvePackage: () => string = () => import.meta.resolve("@earendil-works/pi-coding-agent"),
): string | undefined {
  try {
    const entry = fileURLToPath(resolvePackage());
    const root = dirname(dirname(entry));
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf-8")) as {
      bin?: string | Record<string, string>;
    };
    const bin = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.pi;
    if (bin !== undefined) return join(root, bin);
  } catch {
    // The host is not a sibling dependency: fall through to the running entry.
  }
  if (argv1 !== undefined && existsSync(argv1) && looksLikePiEntry(argv1)) return argv1;
  return undefined;
}

/** Sent as a follow-up at the turn boundary when the soft limit fires (Q34). */
export const WRAP_UP_MESSAGE =
  "Budget ceiling reached. Wrap up now: summarise what you have and stop. Do not start new work.";

export interface RulesFile {
  version: number;
  cwd: string;
  rules: PermissionRule[];
}

export interface RulesHandoff {
  path: string;
  env: Record<string, string>;
  cleanup: () => void;
}

/** Write the rules where the child can read them, and return the variable that names them. */
export function writeRulesFile(rules: readonly PermissionRule[], cwd: string): RulesHandoff {
  const dir = mkdtempSync(join(tmpdir(), "pi-agent-brief-"));
  const path = join(dir, RULES_FILE);
  const file: RulesFile = { version: RULES_VERSION, cwd, rules: [...rules] };
  writeFileSync(path, JSON.stringify(file), "utf-8");
  return {
    path,
    env: { [RULES_ENV]: path },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/**
 * Read the rules on the child side. `undefined` means the variable was not set, which is
 * the normal case for a child that was not started by `agent`.
 */
export function readRulesFile(
  path: string | undefined,
): { file: RulesFile } | { error: string } | undefined {
  if (path === undefined || path === "") return undefined;

  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { error: `cannot read permission rules at ${path}: ${reason}` };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { error: `permission rules at ${path} are not valid JSON: ${reason}` };
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { error: `permission rules at ${path} must be an object` };
  }
  const record = parsed as Record<string, unknown>;
  if (record.version !== RULES_VERSION) {
    return {
      error: `permission rules at ${path} have version ${String(record.version)}, expected ${RULES_VERSION}`,
    };
  }
  if (typeof record.cwd !== "string" || record.cwd === "") {
    return { error: `permission rules at ${path} must carry a cwd` };
  }

  const rules = parsePermissionRules(record.rules);
  if (typeof rules === "string") return { error: `permission rules at ${path}: ${rules}` };
  return { file: { version: RULES_VERSION, cwd: record.cwd, rules } };
}

/** The slice of `RpcClient` this module uses. Narrow on purpose, so a harness can fake it. */
export interface ChildClient {
  start(): Promise<void>;
  stop(): Promise<void>;
  onEvent(listener: (event: unknown) => void): () => void;
  getStderr(): string;
  prompt(message: string): Promise<unknown>;
  followUp(message: string): Promise<unknown>;
  abort(): Promise<void>;
  waitForIdle(timeout?: number): Promise<void>;
  getSessionStats(): Promise<ChildStats>;
  getLastAssistantText(): Promise<string | null>;
  /**
   * The session's messages, so a model-level failure (`stopReason: "error"`) can be told
   * apart from a clean finish. Optional: a fake client in a test need not implement it.
   */
  getMessages?(): Promise<unknown[]>;
  /** Reopen a saved session, so a run that hit a ceiling can continue (Q65). */
  switchSession(path: string): Promise<unknown>;
}

export interface ChildStats {
  sessionFile?: string;
  tokens?: { total?: number };
  cost?: number;
  contextUsage?: { percent?: number | null } | null;
}

/**
 * Split `provider/modelId`. Fuzzy resolution is out (Q25): a model string without a
 * provider keeps an empty provider and lets the host resolve it.
 */
export function splitModel(model: string): { provider: string; model: string } {
  const slash = model.indexOf("/");
  if (slash <= 0) return { provider: "", model };
  return { provider: model.slice(0, slash), model: model.slice(slash + 1) };
}

/** What the parent session offers a child that does not set its own value. */
export interface ParentDefaults {
  model?: { provider: string; model: string };
  thinking?: ThinkingLevel;
}

/**
 * The model a child runs on, most specific layer first (Q95):
 *
 *   1. the step's or call's explicit `model` (passed as `override`),
 *   2. the agent's own `model` field,
 *   3. the parent session's model.
 *
 * The official example inherits the dispatching session's model, and a shipped agent
 * carries no `model` field, so without inheritance `agent` runs on whatever the child's
 * default settings happen to be - which can be a different model or an invalid one.
 */
export function resolveChildModel(
  agent: AgentConfig,
  parent: ParentDefaults,
  override?: string,
): { provider: string; model: string } | undefined {
  if (override !== undefined) return splitModel(override);
  if (agent.model !== undefined) return splitModel(agent.model);
  return parent.model;
}

/** The thinking level a child runs on: its own `thinking` field, else the parent's. */
export function resolveChildThinking(
  agent: AgentConfig,
  parent: ParentDefaults,
): ThinkingLevel | undefined {
  return agent.thinking ?? parent.thinking;
}

/**
 * The parent's physical model, for a child that inherits it (Q106).
 *
 * With `pi-thinking-shift`, the parent runs on a virtual model (`api: "pi-virtual"`), and
 * passing that to a child fails with `Unknown provider "auto"`. A virtual model is replaced
 * by the physical model recorded on the last assistant message; a physical parent model
 * passes through unchanged.
 */
export function inheritedModel(
  ctx: ExtensionContext,
): { provider: string; model: string } | undefined {
  const current = ctx.model;
  if (current === undefined) return undefined;
  if (current.api !== "pi-virtual") return { provider: current.provider, model: current.id };

  const branch = ctx.sessionManager.getBranch() as Array<{
    type?: string;
    message?: { role?: string; provider?: string; model?: string };
  }>;
  for (let index = branch.length - 1; index >= 0; index -= 1) {
    const entry = branch[index];
    if (entry?.type !== "message") continue;
    const message = entry.message;
    if (message?.role !== "assistant") continue;
    if (
      typeof message.provider === "string" &&
      message.provider !== "" &&
      typeof message.model === "string" &&
      message.model !== ""
    ) {
      return { provider: message.provider, model: message.model };
    }
  }
  return undefined;
}

/**
 * The coarse level of enforcement (Q17): filter the tool list before the child starts.
 *
 * `extensionPath` makes the child load *this* extension explicitly. Without it the child
 * would only enforce the permission rules if the package happened to be installed
 * globally, which is open decision 4 in `API-NOTES.md` — a silent no-op is the worst
 * possible failure for a permission system, so the path is passed rather than assumed.
 *
 * `--no-session` is deliberately absent — see Q42.
 */
/**
 * True when this package was loaded from a path the child will not discover, so the child
 * must be started with `-ne` to avoid loading a second copy of the same tools (Q88).
 *
 * The installed copy (under the agent dir) and a project install (under `.pi/extensions`)
 * are discovered by the child at the same path, so they do not conflict. A checkout loaded
 * with `-e` is not discovered; without `-ne` the child discovers the installed copy and the
 * host rejects the duplicate `agent` tool and flags.
 */
export function isCheckoutEntry(entry: string, agentDir: string, cwd: string): boolean {
  const resolved = resolve(entry);
  const roots = [resolve(agentDir), resolve(cwd, ".pi", "extensions")];
  return !roots.some((root) => resolved === root || resolved.startsWith(`${root}${sep}`));
}

export function buildArgs(
  agent: AgentConfig,
  extensionPath?: string,
  thinking: ThinkingLevel | undefined = agent.thinking,
  noExtensions = false,
  noSkills = false,
): string[] {
  const args: string[] = [];

  // `extensions: false` means the child inherits no discovered extension (Q45). A checkout
  // entry is not discovered by the child, so without `-ne` the child discovers the
  // installed copy and conflicts with the explicit `--extension` (Q88).
  if (agent.extensions === false || noExtensions) args.push("-ne");
  // `skills: false` on the agent (and no call-level list) disables the child's loader.
  if (noSkills) args.push("--no-skills");
  if (extensionPath !== undefined) args.push("--extension", extensionPath);
  if (thinking !== undefined) args.push("--thinking", thinking);
  if (agent.tools !== undefined) {
    if (agent.tools.length === 0) args.push("--no-tools");
    else args.push("--tools", agent.tools.join(","));
  }
  if (agent.disallowedTools !== undefined && agent.disallowedTools.length > 0) {
    args.push("--exclude-tools", agent.disallowedTools.join(","));
  }
  if (agent.systemPrompt !== "") {
    const flag = agent.promptMode === "append" ? "--append-system-prompt" : "--system-prompt";
    args.push(flag, agent.systemPrompt);
  }

  return args;
}

/**
 * The variables the child may inherit from the parent's environment (TD-privacy-5).
 *
 * Only the `PI_*` namespace is safe to pass through: that is Pi's own configuration
 * (proxy model, base URL, the `PI_AGENT_BRIEF_*` flags this extension sets) and
 * `PI_AGENT_BRIEF_RULES`, which names the rules file the child must read. Everything else
 * — caller-side tokens, git credentials, provider API keys outside the `PI_` namespace —
 * stays out of the child session and its logs.
 */
export function childEnv(parentEnv: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(parentEnv)) {
    if (key.startsWith("PI_")) out[key] = value;
  }
  return out;
}

/**
 * Wrap a spawn request under the sandbox policy, returning the `argv` and `env` that
 * `RpcClient` should use. At level `"none"` (the default, no `.pi/sandbox.json`) returns
 * `undefined` — no wrap, no runtime dependency on `pi-confinement-core`.
 *
 * `confinementLevel`, when provided, is the level reported by the pi-confinement Pi
 * extension. `"unavailable"` fails closed: the function throws instead of falling back
 * to an unsandboxed spawn. Any other level is reported through to the caller and used
 * as the `describe` field when pi-confinement-core cannot be probed directly.
 *
 * The logical chain:
 *   1. `wrapWithSandboxArgv(...)` loads the policy and calls `wrapSpawn`, which is
 *      fail-closed: a failed probe throws, never falls back to running unsandboxed.
 *   2. `cliPath: argv[0]`, `args: argv.slice(1)`, `env` are passed to `RpcClient`.
 *   3. `describe` ("none" | "policy" | "srt (fs+net)") names the isolation level and goes
 *      into the wake message.
 *
 * `pi-confinement-core` is loaded dynamically and is optional: when it is not installed,
 * the function degrades to passthrough instead of crashing the extension.
 */
export async function wrapWithSandboxArgv(
  command: string,
  args: string[],
  cwd: string,
  env: Record<string, string>,
  confinementLevel?: ConfinementLevel,
): Promise<{ argv: string[]; env: Record<string, string>; describe: string } | undefined> {
  // Fail closed: pi-confinement says sandboxing is unavailable. Never fall back to
  // an unsandboxed spawn — a headless child has no one to ask.
  if (confinementLevel === "unavailable") {
    throw new Error("confinement unavailable: pi-confinement refused sandboxing");
  }

  let policy: SandboxPolicy;
  try {
    const mod = (await import("pi-confinement-core")) as unknown as {
      loadPolicy: (cwd?: string) => Promise<SandboxPolicy>;
    };
    policy = await mod.loadPolicy(cwd);
  } catch {
    // pi-confinement-core is not installed: no sandbox available. Degrade to passthrough.
    return undefined;
  }
  if (policy.level === "none") return undefined;

  const { wrapSpawn } = await import("pi-confinement-core");
  const wrapped = await wrapSpawn({ command, args, cwd, env }, policy);
  return {
    argv: [wrapped.command, ...wrapped.args],
    env: wrapped.env,
    describe: wrapped.describe,
  };
}

/** Kill a process tree: the wrapper and every descendant (used for sandboxed children). */
export function killTree(pid: number): void {
  if (process.platform === "win32") {
    try {
      spawnSync("taskkill", ["/F", "/T", "/PID", String(pid)], {
        stdio: "ignore",
        windowsHide: true,
      });
    } catch {
      // Nothing else to try on Windows.
    }
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // The process is already gone.
    }
  }
}

/**
 * Build a child client. The rules file is written here, so the child reads exactly the
 * rules this call was authorised with, and cleaned up when the child stops.
 *
 * `extensionPath` points at this package's entry, so the child enforces the rules whether
 * or not the package is installed globally. This is the only place that constructs an
 * `RpcClient`; `index.ts` wires it in and `runChild` drives it.
 */
export async function createClient(
  agent: AgentConfig,
  cwd: string,
  parent: ParentDefaults = {},
  extensionPath?: string,
  modelOverride?: string,
  noSkills = false,
  confinementLevel?: ConfinementLevel,
): Promise<{ client: ChildClient; confinementLevel?: string }> {
  const handoff = writeRulesFile(agent.permissions ?? [], cwd);
  const cliPath = resolveHostCliPath();
  const model = resolveChildModel(agent, parent, modelOverride);
  const thinking = resolveChildThinking(agent, parent);
  const env: Record<string, string> = {
    ...childEnv(process.env as Record<string, string>),
    ...handoff.env,
  };
  if (agent.temperature !== undefined) env.PI_AGENT_BRIEF_TEMPERATURE = String(agent.temperature);
  if (agent.seed !== undefined) env.PI_AGENT_BRIEF_SEED = String(agent.seed);

  // Build the CLI arguments, then wrap them under the sandbox policy. The wrap returns
  // the argv/env that RpcClient should use, plus a `describe` naming the isolation level.
  const args = buildArgs(
    agent,
    extensionPath,
    thinking,
    extensionPath !== undefined && isCheckoutEntry(extensionPath, getAgentDir(), cwd),
    noSkills,
  );
  const wrapped =
    cliPath === undefined ? undefined : await wrapWithSandboxArgv(cliPath, args, cwd, env, confinementLevel);
  const wrappedLevel = wrapped?.describe;
  const finalCliPath = wrapped?.argv[0] ?? cliPath;
  const finalArgs = wrapped?.argv.slice(1) ?? args;
  const finalEnv = wrapped?.env ?? env;

  const client = new RpcClient({
    cwd,
    env: finalEnv,
    ...(finalCliPath === undefined ? {} : { cliPath: finalCliPath }),
    ...(model === undefined ? {} : model),
    // A checkout entry is not discovered by the child; `-ne` keeps it from loading the
    // installed copy and conflicting with the explicit `--extension` (Q88).
    args: finalArgs,
  });

  const stop = client.stop.bind(client);
  client.stop = async () => {
    try {
      await stop();
    } finally {
      handoff.cleanup();
    }
  };

  return {
    client: client as unknown as ChildClient,
    ...(wrappedLevel === undefined ? {} : { confinementLevel: wrappedLevel }),
  };
}

/**
 * Build the child prompt. Skill pointers go first, then the call-scoped context (Q68),
 * then the task. Context is distinct from AGENTS.md, which Pi injects as repository context.
 */
export function composePrompt(
  task: string,
  pointers: readonly string[],
  context?: string,
): string {
  const parts: string[] = [];
  if (context !== undefined && context.trim() !== "") parts.push(context);
  if (pointers.length > 0) parts.push(pointers.join("\n"));
  parts.push(task);
  return parts.join("\n\n");
}

/** Pull usage out of a `message_end` for an assistant message, and nothing else. */
export function assistantUsage(event: unknown): UsageTotals | undefined {
  if (typeof event !== "object" || event === null) return undefined;
  const record = event as { type?: unknown; message?: unknown };
  if (record.type !== "message_end") return undefined;
  const message = record.message;
  if (typeof message !== "object" || message === null) return undefined;
  const fields = message as { role?: unknown; usage?: unknown };
  if (fields.role !== "assistant") return undefined;
  if (typeof fields.usage !== "object" || fields.usage === null) return undefined;
  return fields.usage as UsageTotals;
}

/**
 * The last assistant message in a session's message list, or `undefined` when there is
 * none. Used to detect a model-level failure that the process exit code does not show.
 */
export function lastAssistantMessage(
  messages: readonly unknown[] | undefined,
): { stopReason?: unknown; errorMessage?: unknown; content?: unknown } | undefined {
  if (messages === undefined) return undefined;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (typeof message !== "object" || message === null) continue;
    const record = message as {
      role?: unknown;
      stopReason?: unknown;
      errorMessage?: unknown;
      content?: unknown;
    };
    if (record.role !== "assistant") continue;
    return record;
  }
  return undefined;
}

/**
 * Whether the last assistant message carried any text, or `undefined` when the host did not
 * report its content at all.
 *
 * A run that ends on a thinking-only message is a real failure mode: the model stopped
 * without writing an answer, `getLastAssistantText()` skips the empty message, and the
 * digest becomes a fragment of an earlier turn. Reporting that as `ok` is a lie that costs
 * the caller a turn (Q114). `undefined` is the honest answer when there is no content to
 * inspect — a client that does not expose it, or a message a test built by hand.
 */
export function assistantHasText(
  message: { content?: unknown } | undefined,
): boolean | undefined {
  if (message === undefined) return undefined;
  const content = message.content;
  if (!Array.isArray(content)) return undefined;
  for (const block of content) {
    if (typeof block !== "object" || block === null) continue;
    const record = block as { type?: unknown; text?: unknown };
    if (record.type === "text" && typeof record.text === "string" && record.text.trim() !== "") {
      return true;
    }
  }
  return false;
}

/**
 * The body for a run whose last message carried no text (Q114). The fragment is kept: a
 * child that ran for minutes may still have produced something worth reading, and throwing
 * it away would hide the work that was paid for.
 */
export function noResultBody(text: string): string {
  const head = "the child stopped without writing a result: its last message carried no text";
  return text.trim() === "" ? head : `${head}; the text below is from an earlier turn\n\n${text}`;
}

/**
 * The summarisation call's usage, from a `compaction_end` event (Q86). The host emits
 * `compaction_end` with `result.usage`, not a `message_end`, so a runner that only listens
 * to `message_end` undercounts the spend by the compaction call.
 */
export function compactionUsage(event: unknown): UsageTotals | undefined {
  if (typeof event !== "object" || event === null) return undefined;
  const record = event as { type?: unknown; result?: unknown; aborted?: unknown };
  if (record.type !== "compaction_end" || record.aborted === true) return undefined;
  const result = record.result;
  if (typeof result !== "object" || result === null) return undefined;
  const usage = (result as { usage?: unknown }).usage;
  if (typeof usage !== "object" || usage === null) return undefined;
  return usage as UsageTotals;
}

/**
 * The largest delay `setTimeout` accepts (2^31-1 ms, about 24.8 days).
 *
 * `RpcClient.waitForIdle` defaults to 60 000 ms and **rejects** when it fires, so calling it
 * without an argument made the host's default the real ceiling: every child that worked for
 * more than a minute ended as `error`, with no session file and its tokens already spent
 * (Q76). `agent` owns the policy instead — the stop comes from the caller's abort signal or
 * from `timeoutMs`, and the host timer is pushed out of reach.
 */
export const IDLE_WAIT_MAX_MS = 2_147_483_647;

/** How a wait ended: the child settled, the wall-clock checkpoint fired, or the caller stopped it. */
export type WaitOutcome = "settled" | "timeout" | "cancelled";

/**
 * Wait for the child to settle, but give up on `timeoutMs` or on the caller's abort.
 *
 * The child's promise is raced, not abandoned: a rejection still propagates, so a child that
 * dies is reported as an error rather than as a timeout.
 */
async function waitForSettle(
  promise: Promise<unknown>,
  ms: number | undefined,
  signal: AbortSignal | undefined,
): Promise<WaitOutcome> {
  if (signal?.aborted === true) return "cancelled";

  const racers: Array<Promise<WaitOutcome>> = [promise.then(() => "settled" as const)];
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (ms !== undefined) {
    racers.push(
      new Promise<WaitOutcome>((resolve) => {
        timer = setTimeout(() => resolve("timeout"), ms);
      }),
    );
  }
  let onAbort: (() => void) | undefined;
  if (signal !== undefined) {
    racers.push(
      new Promise<WaitOutcome>((resolve) => {
        onAbort = () => resolve("cancelled");
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    );
  }

  try {
    return await Promise.race(racers);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (signal !== undefined && onAbort !== undefined) signal.removeEventListener("abort", onAbort);
  }
}

export interface RunRequest {
  agent: AgentConfig;
  task: string;
  cwd: string;
  /** Per-call ceiling. */
  callLimits: BudgetScope;
  /** Per-session ceiling. */
  sessionLimits: BudgetScope;
  /**
   * Individual counter for this child: each step gets its own `SessionCounter` so a
   * `tasks[]`/`chain[]` step cannot spend another child's budget. Session-level ceiling
   * is enforced by the parent aggregating finished steps' spend (see `executePlan` in
   * `tool.ts`).
   */
  counter: SessionCounter;
  timeoutMs?: number;
  /**
   * The caller's abort signal. When it fires the child is aborted and stopped, so a run with
   * no wall-clock ceiling can still be stopped from the parent (Q76).
   */
  signal?: AbortSignal;
  /** Session file to reopen before prompting; absent means a fresh child (Q65). */
  resume?: string;
  /** Call-scoped context prepended to the child prompt (Q68). */
  context?: string;
  /** Effective model for this child (step > call > agent > parent, Q95). Absent keeps
   *  the agent/parent inheritance resolved by `createClient`. */
  model?: string;
  /** Confinement level from the pi-confinement extension ("none" | "policy" | "kernel" | "unavailable"); goes
   *  into the wake message and the step envelope. */
  confinementLevel?: string;
  client: ChildClient;
  skillPointers?: readonly string[];
  /**
   * Called with each turn's usage as it arrives (on `message_end` / `compaction_end`), so
   * the parent can show live token counts before the child finishes (Q63).
   */
  onUsage?: (usage: UsageTotals) => void;
}

/** The session accumulator, mutable so concurrent runs share one ceiling. */
export interface SessionCounter {
  state: BudgetState;
  /** Tokens committed to in-flight steps that have not reported usage yet (Q70). */
  reserved?: number;
}

export interface RunOutcome {
  status: BriefStatus;
  text: string;
  /** Wall-clock time this child took, in milliseconds (Q107). A fake client in a test
   *  need not report one, so it is optional; `runChild` always sets it. */
  durationMs?: number;
  /** Tokens spent by *this* call, not by the session. */
  tokens: number;
  cost: number | undefined;
  contextPercent: number | undefined;
  sessionFile: string | undefined;
  /** Confinement level from the pi-confinement extension; goes into the wake message (Q-sandbox). */
  confinementLevel?: string;
  stderr: string;
  /** Set when the budget, not the agent, ended the run. */
  budgetReason?: string;
  /** Set when the caller aborted the run. */
  stopReason?: string;
  /**
   * The child's accumulated usage, so the parent can add it to its own totals with
   * `pi.appendUsage` (Q85). Absent when the child reported no `message_end`.
   */
  usage?: UsageTotals;
}

const SEVERITY = { ok: 0, "wrap-up": 1, abort: 2 } as const;

function worse(
  a: "ok" | "wrap-up" | "abort",
  b: "ok" | "wrap-up" | "abort",
): "ok" | "wrap-up" | "abort" {
  return SEVERITY[a] >= SEVERITY[b] ? a : b;
}

/**
 * Run one child to completion, a timeout, or the budget.
 *
 * Usage is accumulated on `message_end` rather than read from `getSessionStats()` at the
 * end, because the ceiling has to fire *during* the run — a ceiling checked after the fact
 * is a report, not a limit. Two accumulators run side by side: one for this call, one for
 * the session, and the more severe verdict wins.
 */
export async function runChild(request: RunRequest): Promise<RunOutcome> {
  const { client, callLimits, sessionLimits, counter } = request;
  // The clock starts before the spawn, so the figure covers process start-up too: that is
  // the time the caller actually waits (Q107).
  const startedAt = Date.now();
  let call = emptyBudget();
  // Widened to `string` on purpose: the value is assigned from an event callback, which
  // control-flow analysis cannot see, so a union annotation would be narrowed to "ok" and
  // the `abort` comparison below would be reported as impossible.
  let budgetVerdict = "ok";
  let budgetReason: string | undefined;
  let wrappedUp = false;
  let aborted = false;
  /** The child's own usage, summed across turns, for the parent's `appendUsage` (Q85). */
  let childUsage: UsageTotals | undefined;

  const unsubscribe = client.onEvent((event) => {
    // A turn's usage arrives on `message_end`; the compaction summarisation call arrives on
    // `compaction_end` instead. Both are spend, so both feed the same accumulators (Q86).
    const usage = assistantUsage(event) ?? compactionUsage(event);
    if (usage === undefined) return;
    childUsage = addUsage(childUsage, usage);
    // Stream the turn's usage to the caller so live token counts can be shown before
    // the child finishes (Q63).
    request.onUsage?.(usage);

    const callResult = recordUsage(call, usage, callLimits);
    call = callResult.state;
    const sessionResult = recordUsage(counter.state, usage, sessionLimits);
    counter.state = sessionResult.state;

    const verdict = worse(callResult.verdict, sessionResult.verdict);
    if (verdict === "ok") return;
    budgetVerdict = verdict;
    budgetReason = callResult.verdict === verdict ? callResult.reason : sessionResult.reason;

    if (verdict === "wrap-up" && !wrappedUp) {
      wrappedUp = true;
      void client.followUp(WRAP_UP_MESSAGE);
    }
    if (verdict === "abort" && !aborted) {
      aborted = true;
      void client.abort();
    }
  });

  let timedOut = false;
  let cancelled = false;
  let text = "";
  let stats: ChildStats | undefined;
  let stderr = "";
  let failure: string | undefined;
  /** The last assistant message's `stopReason`/`errorMessage`, when the client exposes it. */
  let modelError: string | undefined;
  /** True when the last assistant message carried no text at all (Q114). */
  let lastHadNoText = false;

  try {
    // A caller that aborted before the spawn must not pay for a child (Q76).
    if (request.signal?.aborted === true) {
      cancelled = true;
    } else {
      await client.start();
      if (request.resume !== undefined) await client.switchSession(request.resume);
      await client.prompt(composePrompt(request.task, request.skillPointers ?? [], request.context));
      const settled = await waitForSettle(
        client.waitForIdle(IDLE_WAIT_MAX_MS),
        request.timeoutMs,
        request.signal,
      );
      if (settled === "timeout") {
        timedOut = true;
        await client.abort();
      } else if (settled === "cancelled") {
        cancelled = true;
        await client.abort();
      }
    }
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  } finally {
    stderr = client.getStderr();
    unsubscribe();
    // Read the numbers before stopping: a failed, cancelled or timed-out run still has a
    // session file, and `resume` needs it exactly then (Q27, Q76).
    try {
      stats = await client.getSessionStats();
    } catch {
      // The child never started, or is already gone.
    }
    try {
      text = (await client.getLastAssistantText()) ?? "";
    } catch {
      // Same.
    }
    // A provider error (e.g. 403) does not throw: the child exits 0 with an assistant
    // message whose `stopReason` is `"error"` and whose content is empty. Without this
    // check the run would be reported as `ok` with zero tokens and no digest.
    // A message that stopped cleanly but carried no text is the same lie in a different
    // shape: `getLastAssistantText()` skips it, so the digest is an earlier turn (Q114).
    try {
      const messages = await client.getMessages?.();
      const last = lastAssistantMessage(messages);
      if (last?.stopReason === "error") {
        modelError =
          typeof last.errorMessage === "string" && last.errorMessage !== ""
            ? last.errorMessage
            : "the model returned an error";
      } else {
        lastHadNoText = assistantHasText(last) === false;
      }
    } catch {
      // The client does not expose messages, or is already gone.
    }
    try {
      await client.stop();
    } catch {
      // The child is already gone; a stop failure must not mask the real outcome.
    }
  }

  // A run that was stopped, timed out or hit its ceiling has its own reason for an empty
  // body, and that reason is more useful than "no text" (Q114).
  const noResult =
    lastHadNoText && !cancelled && !timedOut && budgetVerdict !== "abort"
      ? noResultBody(text)
      : undefined;

  const status: BriefStatus = failure !== undefined
    ? "error"
    : cancelled
      ? "aborted"
      : timedOut
        ? "timeout"
        : budgetVerdict === "abort"
          ? "aborted"
          : modelError !== undefined || noResult !== undefined
            ? "error"
            : "ok";

  const body = failure ?? modelError ?? noResult ?? text;
  const outcome: RunOutcome = {
    status,
    // A cancelled run usually has no final message: say why the body is empty.
    text: cancelled && body === "" ? "stopped by the caller before the agent finished" : body,
    durationMs: Date.now() - startedAt,
    tokens: call.tokens,
    cost: call.cost,
    contextPercent: stats?.contextUsage?.percent ?? undefined,
    sessionFile: stats?.sessionFile,
    confinementLevel: request.confinementLevel,
    stderr,
  };
  if (budgetReason !== undefined) outcome.budgetReason = budgetReason;
  if (cancelled) outcome.stopReason = "stopped by the caller";
  if (childUsage !== undefined) outcome.usage = childUsage;
  return outcome;
}
