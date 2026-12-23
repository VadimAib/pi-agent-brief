/**
 * tool.ts — schema, mode validation, dispatch. It never spawns a process itself: the
 * `runChild` it calls is injected, so the whole dispatch path can be exercised against a
 * fake client.
 *
 * Three modes, exactly one per call:
 *
 *   `task`   one child.
 *   `tasks`  up to 8 children, 4 at a time (Q10: 4 x 50 KB is a predictable bound).
 *   `chain`  sequential; each step sees the previous step's text.
 *
 * Validation is the widest surface in the project, so every rejection has its own message
 * and its own test. A mode that silently degrades is worse than one that refuses.
 */

import type { AgentConfig } from "./agents.ts";
import type { ConfinementLevel } from "./confinement.ts";
import {
  CHILD_FIXED_COST_TOKENS,
  DEFAULT_CALL_BUDGET,
  MAX_TOKENS_FLAG,
  UNLIMITED,
  checkSessionBudget,
  emptyBudget,
  resolveBudget,
  usageTokens,
  type BudgetScope,
  type BudgetState,
} from "./budget.ts";
import type { BriefOutcome } from "./result.ts";
import type {
  ChildClient,
  RunOutcome,
  RunRequest,
  SessionCounter,
} from "./runner.ts";

export type AgentMode = "single" | "tasks" | "chain";

/** Four at a time, eight per call (Q10). */
export const MAX_CONCURRENT = 4;
export const MAX_STEPS = 8;

/** CLI flag for the concurrency limit (Q10=b, Q21=d). */
export const MAX_CONCURRENT_FLAG = "agent-max-concurrent";

/** CLI flag that makes `agent` run synchronously (Q105). Synchronous execution blocks the
 * main session until every child finishes, so it is a human decision, not a model one:
 * the model-facing schema has no `background` field, and only this flag turns sync on.
 */
export const SYNC_FLAG = "agent-sync";

/**
 * CLI flag that allows a child to run at the `kernel` confinement level.
 *
 * `kernel` is the real process boundary (Seatbelt / bubblewrap / Windows restricted token
 * + WFP) and is the slowest level. A headless child has no one to ask, so without this
 * flag a `kernel` request is refused with a message naming the flag. In the main session
 * with a UI the model also gets a confirmation dialog (see `index.ts`).
 */
export const ALLOW_KERNEL_FLAG = "agent-allow-kernel";

/** Re-export the confinement level type from confinement.ts so every module uses one type
 *  (`none` | `policy` | `kernel` | `unavailable`). `"unavailable"` comes from pi-confinement's
 *  probeError and is not a model-facing level — only the three concrete levels are accepted
 *  in the schema and the frontmatter.
 */
export type { ConfinementLevel } from "./confinement.ts";

/** Validate a confinement level string. Only the three concrete levels; `"unavailable"` is not a model-facing level. */
export function parseConfinementLevel(value: unknown, where: string): { level: "none" | "policy" | "kernel" } | { error: string } {
  if (value !== "none" && value !== "policy" && value !== "kernel") {
    return { error: `${where} must be "none", "policy" or "kernel"` };
  }
  return { level: value };
}

/**
 * Mutex serializing writer steps in `tasks[]` mode. Two children holding `write`/`edit`/`bash`
 * can race in one tree; this guarantees writer steps never overlap while non-writer steps keep
 * full concurrency. A promise chain: each writer waits for the previous one's promise. Because
 * the read-update of `writerLock` is synchronous (no `await` between them) and JavaScript is
 * single-threaded, the handoff is atomic — no two writers can observe the same `previous`.
 */
let writerLock: Promise<RunOutcome | undefined> = Promise.resolve(undefined);

/** True when an agent could write to the filesystem: no tool restriction, or write/edit/bash present. */
function isWriterAgent(agent: AgentConfig): boolean {
  const tools = agent.tools;
  if (tools === undefined) return true;
  return tools.includes("write") || tools.includes("edit") || tools.includes("bash");
}

export interface AgentStep {
  agent: string;
  task: string;
  label: string;
  /** Explicit writer override; absent means "infer from the agent" (Q62). */
  writes?: boolean;
  /** Skills for this step only; unioned with agent and call-level skills (Q67). */
  skills?: string[];
  /** Per-child isolated ceiling: this child cannot spend more than its own limit,
   *  and reserving it does not block siblings from starting (Q78). */
  maxTokens?: number;
  maxCostUsd?: number;
  /** Model for this step only, as `provider/model-id`. Overrides the call, the agent
   *  and the parent session (Q95). Absent keeps the inheritance chain. */
  model?: string;
  /** Confinement level for this step only (Q-confinement). Overrides the call, the agent
   *  and the pi-confinement extension level. `kernel` requires the `--agent-allow-kernel`
   *  flag (or a UI confirmation in the main session). Absent keeps the inheritance chain. */
  confinement?: ConfinementLevel;
}

/** True when this step must wait for other writers: an explicit `writes` wins over the agent (Q62). */
export function isWriterStep(step: AgentStep, agent: AgentConfig): boolean {
  return step.writes ?? isWriterAgent(agent);
}

export interface AgentPlan {
  mode: AgentMode;
  steps: AgentStep[];
  skills?: string[];
  /** Model for every step in this call; a step's own `model` wins (Q95). */
  model?: string;
  maxTokens?: number;
  maxCostUsd?: number;
  timeoutMs?: number;
  /** Session file from a previous run; reopens it instead of starting fresh (Q65). */
  resume?: string;
  /** Which step the `resume` path belongs to; steps before it are skipped (Q74). */
  resumedStepIndex?: number;
  /** Call-scoped context prepended to the child prompt (Q68): task scope, check command,
   *  known facts. Distinct from AGENTS.md, which Pi injects as repository context. */
  context?: string;
  /** Confinement level for every step in this call (Q-confinement); a step's own
   *  `confinement` wins. `kernel` requires `--agent-allow-kernel` or a UI confirmation. */
  confinement?: ConfinementLevel;
}

function nonEmpty(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

function nonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

/** Read one step object. `where` names the position, so the message points at the culprit. */
function parseStep(
  raw: unknown,
  where: string,
  index: number,
  defaultAgent: string,
): { step: AgentStep } | { error: string } {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { error: `${where} must be an object` };
  }
  const entry = raw as Record<string, unknown>;

  const task = nonEmpty(entry.task);
  if (task === undefined) return { error: `${where}.task must be a non-empty string` };

  const agentRaw = entry.agent;
  const agent = agentRaw === undefined ? defaultAgent : nonEmpty(agentRaw);
  if (agent === undefined) return { error: `${where}.agent must be a non-empty string` };

  const labelRaw = entry.label;
  const label = labelRaw === undefined ? `${agent}-${index + 1}` : nonEmpty(labelRaw);
  if (label === undefined) return { error: `${where}.label must be a non-empty string` };

  const writesRaw = entry.writes;
  if (writesRaw !== undefined && typeof writesRaw !== "boolean") {
    return { error: `${where}.writes must be a boolean` };
  }

  const skillsRaw = entry.skills;
  let skills: string[] | undefined;
  if (skillsRaw !== undefined) {
    if (!Array.isArray(skillsRaw)) {
      return { error: `${where}.skills must be an array of skill names` };
    }
    const parsed: string[] = [];
    for (const [index, entry] of skillsRaw.entries()) {
      const name = nonEmpty(entry);
      if (name === undefined) {
        return { error: `${where}.skills[${index}] must be a non-empty string` };
      }
      parsed.push(name);
    }
    skills = parsed;
  }

  const modelRaw = entry.model;
  let model: string | undefined;
  if (modelRaw !== undefined) {
    model = nonEmpty(modelRaw);
    if (model === undefined) return { error: `${where}.model must be a non-empty string` };
  }

  const stepMaxTokensRaw = entry.maxTokens;
  let stepMaxTokens: number | undefined;
  if (stepMaxTokensRaw !== undefined) {
    stepMaxTokens = positiveInt(stepMaxTokensRaw);
    if (stepMaxTokens === undefined) {
      return { error: `${where}.maxTokens must be a positive integer` };
    }
  }

  const stepMaxCostUsdRaw = entry.maxCostUsd;
  let stepMaxCostUsd: number | undefined;
  if (stepMaxCostUsdRaw !== undefined) {
    stepMaxCostUsd = nonNegative(stepMaxCostUsdRaw);
    if (stepMaxCostUsd === undefined) {
      return { error: `${where}.maxCostUsd must be a non-negative number` };
    }
  }

  let stepConfinement: ConfinementLevel | undefined;
  if (entry.confinement !== undefined) {
    const parsed = parseConfinementLevel(entry.confinement, `${where}.confinement`);
    if ("error" in parsed) return { error: parsed.error };
    stepConfinement = parsed.level;
  }

  return {
    step: {
      agent,
      task,
      label,
      ...(writesRaw === undefined ? {} : { writes: writesRaw }),
      ...(skills === undefined ? {} : { skills }),
      ...(model === undefined ? {} : { model }),
      ...(stepMaxTokens === undefined ? {} : { maxTokens: stepMaxTokens }),
      ...(stepMaxCostUsd === undefined ? {} : { maxCostUsd: stepMaxCostUsd }),
      ...(stepConfinement === undefined ? {} : { confinement: stepConfinement }),
    },
  };
}

function parseSteps(
  raw: unknown,
  field: "tasks" | "chain",
  defaultAgent: string,
): { steps: AgentStep[] } | { error: string } {
  if (!Array.isArray(raw)) return { error: `"${field}" must be an array` };
  if (raw.length === 0) return { error: `"${field}" must not be empty` };
  if (raw.length > MAX_STEPS) {
    return { error: `"${field}" holds ${raw.length} steps; the ceiling is ${MAX_STEPS}` };
  }

  const steps: AgentStep[] = [];
  for (const [index, entry] of raw.entries()) {
    const parsed = parseStep(entry, `${field}[${index}]`, index, defaultAgent);
    if ("error" in parsed) return { error: parsed.error };
    steps.push(parsed.step);
  }
  // Step labels must be unique within a call so usage and model attribution
  // cannot be misdirected to the wrong step (duplicate-label finding).
  const seenLabels = new Set<string>();
  for (const step of steps) {
    if (seenLabels.has(step.label)) {
      return { error: `duplicate step label "${step.label}" in "${field}"; labels must be unique` };
    }
    seenLabels.add(step.label);
  }
  return { steps };
}

/**
 * Validate the tool arguments and turn them into a plan. Pure: no agent lookup, no I/O.
 *
 * `defaultAgent` is the free-form path (Q30): `worker` carries no domain, so the role goes
 * in `task`.
 */
export function planBrief(
  input: unknown,
  defaultAgent = "worker",
): { plan: AgentPlan } | { error: string } {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return { error: "arguments must be an object" };
  }
  const args = input as Record<string, unknown>;

  const present = (["task", "tasks", "chain"] as const).filter((key) => args[key] !== undefined);
  if (present.length === 0) {
    return { error: 'exactly one of "task", "tasks" or "chain" is required' };
  }
  if (present.length > 1) {
    return { error: `"task", "tasks" and "chain" are mutually exclusive; got ${present.join(", ")}` };
  }

  const mode: AgentMode = present[0] === "task" ? "single" : present[0] === "tasks" ? "tasks" : "chain";

  let steps: AgentStep[];
  if (mode === "single") {
    const task = nonEmpty(args.task);
    if (task === undefined) return { error: '"task" must be a non-empty string' };
    const agentRaw = args.agent;
    const agent = agentRaw === undefined ? defaultAgent : nonEmpty(agentRaw);
    if (agent === undefined) return { error: '"agent" must be a non-empty string' };
    const labelRaw = args.label;
    const label = labelRaw === undefined ? agent : nonEmpty(labelRaw);
    if (label === undefined) return { error: '"label" must be a non-empty string' };
    steps = [{ agent, task, label }];
  } else {
    const parsed = parseSteps(args[mode], mode, defaultAgent);
    if ("error" in parsed) return { error: parsed.error };
    steps = parsed.steps;
    // `chain` is sequential by definition, so `writes` would be a field we accept and drop.
    if (mode === "chain" && steps.some((step) => step.writes !== undefined)) {
      return { error: '"writes" is only valid in "tasks"; "chain" is sequential' };
    }
  }

  const plan: AgentPlan = { mode, steps };

  if (args.skills !== undefined) {
    if (!Array.isArray(args.skills)) return { error: '"skills" must be an array of skill names' };
    const skills: string[] = [];
    for (const [index, entry] of args.skills.entries()) {
      const name = nonEmpty(entry);
      if (name === undefined) return { error: `skills[${index}] must be a non-empty string` };
      skills.push(name);
    }
    plan.skills = skills;
  }

  // A call-level ceiling is the per-child default for every step; a step's own
  // `maxTokens`/`maxCostUsd` wins over it (Q78). The session ceiling
  // (--agent-max-tokens / --agent-max-cost-usd) remains the total and is outside the
  // model's control: every child's effective ceiling is clamped to the session remainder,
  // so a child can only tighten, never exceed the total.
  if (args.maxTokens !== undefined) {
    const maxTokens = positiveInt(args.maxTokens);
    if (maxTokens === undefined) return { error: '"maxTokens" must be a positive integer' };
    plan.maxTokens = maxTokens;
  }

  if (args.maxCostUsd !== undefined) {
    const maxCostUsd = nonNegative(args.maxCostUsd);
    if (maxCostUsd === undefined) return { error: '"maxCostUsd" must be a non-negative number' };
    plan.maxCostUsd = maxCostUsd;
  }

  // A call-level model is the default for every step; a step's own `model` wins (Q95).
  if (args.model !== undefined) {
    const model = nonEmpty(args.model);
    if (model === undefined) return { error: '"model" must be a non-empty string' };
    plan.model = model;
  }

  if (args.timeoutMs !== undefined) {
    const timeoutMs = positiveInt(args.timeoutMs);
    if (timeoutMs === undefined) return { error: '"timeoutMs" must be a positive integer' };
    plan.timeoutMs = timeoutMs;
  }

  if (args.resume !== undefined) {
    const resume = nonEmpty(args.resume);
    if (resume === undefined) return { error: '"resume" must be a non-empty session path' };
    plan.resume = resume;
  }

  if (args.resumedStepIndex !== undefined) {
    const resumedStepIndex = nonNegativeInt(args.resumedStepIndex);
    if (resumedStepIndex === undefined) {
      return { error: '"resumedStepIndex" must be a non-negative integer' };
    }
    if (plan.resume === undefined) {
      return { error: '"resumedStepIndex" requires "resume"' };
    }
    if (resumedStepIndex >= steps.length) {
      return {
        error: `"resumedStepIndex" ${resumedStepIndex} is out of range; the call has ${steps.length} step(s)`,
      };
    }
    plan.resumedStepIndex = resumedStepIndex;
  }

  if (args.context !== undefined) {
    const context = nonEmpty(args.context);
    if (context === undefined) return { error: '"context" must be a non-empty string' };
    plan.context = context;
  }

  // A call-level confinement is the default for every step; a step's own `confinement` wins
  // (Q-confinement, symmetric with `model` Q95 and `maxTokens` Q78).
  if (args.confinement !== undefined) {
    const parsed = parseConfinementLevel(args.confinement, '"confinement"');
    if ("error" in parsed) return { error: parsed.error };
    plan.confinement = parsed.level;
  }

  return { plan };
}

/** Everything dispatch needs, injected so the harness can supply a fake client. */
export interface DispatchDeps {
  cwd: string;
  /** Per-session ceiling. */
  sessionLimits: BudgetScope;
  /**
   * The shared session accumulator. One object per parent session, restored from the
   * branch on `session_start`, so a second call cannot reset the ceiling and a background
   * job and a foreground call count against the same total (Q32/Q37/Q65). Omitted in
   * tests and the harness, where each call starts from zero.
   */
  sessionCounter?: SessionCounter;
  /** Concurrency limit for `tasks[]`; defaults to `MAX_CONCURRENT`. Bounded by `MAX_STEPS`. */
  maxConcurrent?: number;
  resolveAgent(name: string): AgentConfig | undefined;
  /** Pointer lines for the skills armed on this step. */
  skillPointers(agent: AgentConfig, callSkills: readonly string[] | undefined): string[];
  /** True when the child must start with `--no-skills` (agent `skills: false`). */
  noSkills?(agent: AgentConfig, callSkills: readonly string[] | undefined): boolean;
  /** A fresh client per step: every step is its own child process. `model` is the
   *  effective model for that step (step > call > agent > parent, Q95). `noSkills`
   *  disables the child's skill loader. `confinement` is the effective confinement level
   *  for that step (step > call > agent > pi-confinement extension, Q-confinement).
   *  The sandbox wrap may change `cliPath`/`args`/`env` and returns an isolation level
   *  that goes into the wake message. */
  createClient(
    agent: AgentConfig,
    model?: string,
    noSkills?: boolean,
    confinement?: ConfinementLevel,
  ): Promise<{ client: ChildClient; confinementLevel?: string }>;
  runChild(request: RunRequest): Promise<RunOutcome>;
  /**
   * The default confinement level from the pi-confinement Pi extension (Q-confinement).
   * `undefined` when the extension is not loaded — the child runs at whatever level the
   * caller asked for, or none. This is the last layer in the precedence chain:
   * `step > call > agent > deps.confinementLevel`.
   */
  confinementLevel?: ConfinementLevel;
  /**
   * True when the human has allowed a `kernel`-level child this session (via the
   * `--agent-allow-kernel` flag or a UI confirmation). When false and a step asks for
   * `kernel`, the step is refused with a message naming the flag. In the main session
   * with a UI, `index.ts` may also show a confirmation dialog before the run (Q105.
   * Headless children never see the dialog — they get the refusal).
   */
  allowKernel?: boolean;
  /**
   * Confirm a `kernel`-level child with the human through the UI. Returns true when
   * approved, false when refused. Undefined when there is no UI (headless child) —
   * the caller then falls back to the `allowKernel` flag alone.
   */
  confirmKernel?: (step: AgentStep) => Promise<boolean>;
  /**
   * The caller's abort signal, forwarded to every child (Q76). With no wall-clock ceiling by
   * default, this is what stops a run: the parent's abort reaches the child, and a `chain`
   * starts no further step once it fires.
   */
  signal?: AbortSignal;
  /** Called as each step finishes, in completion order, so the caller can stream progress (Q63). */
  onStep?(outcome: BriefOutcome, index: number, total: number): void;
  /**
   * Called with a step's live token count as each turn's usage arrives, so the parent can
   * show live numbers before the child finishes (Q63).
   */
  onUsage?(label: string, tokens: number, index: number, total: number): void;
  /** Injected so the record timestamp is not read from a clock inside a pure module. */
  now(): number;
}

export interface ExecutionResult {
  outcomes: BriefOutcome[];
  /** Set when the session budget refused a step before it started. */
  refused?: string;
  /** The cumulative session spend after this call, so the caller can persist it. */
  sessionState: BudgetState;
}

function toOutcome(
  step: AgentStep,
  run: RunOutcome,
  maxTokens: number,
  sessionRemaining: number | undefined,
  budgetSource: "call" | "session" | "agent" | "none",
): BriefOutcome {
  return {
    label: step.label,
    status: run.status,
    durationMs: run.durationMs,
    tokens: run.tokens,
    maxTokens,
    cost: run.cost,
    contextPercent: run.contextPercent,
    sessionFile: run.sessionFile,
    confinementLevel: run.confinementLevel,
    sessionRemaining,
    budgetSource,
    ...(run.budgetReason === undefined ? {} : { budgetReason: run.budgetReason }),
    ...(run.stopReason === undefined ? {} : { stopReason: run.stopReason }),
    ...(run.usage === undefined ? {} : { usage: run.usage }),
    text: run.text,
  };
}

/** Run `items` with at most `limit` in flight, preserving input order in the result. */
async function pool<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;

  async function lane(): Promise<void> {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index]!, index);
    }
  }

  const lanes = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: lanes }, () => lane()));
  return results;
}

/**
 * Dispatch a plan.
 *
 * The session budget is checked before every step, not once per call: a `chain` that
 * exhausts the budget on step two must not start step three (Q37).
 */
/** Run `work` while holding `amount` tokens of the session budget, releasing them after. */
async function withReservation<T>(
  counter: SessionCounter,
  amount: number,
  work: () => Promise<T>,
): Promise<T> {
  const reservedBefore = counter.reserved ?? 0;
  counter.reserved = reservedBefore + amount;
  try {
    return await work();
  } finally {
    counter.reserved = reservedBefore;
  }
}

/**
 * Dispatch a plan.
 *
 * The session budget is checked before every step, not once per call: a `chain` that
 * exhausts the budget on step two must not start step three (Q37).
 *
 * The check counts tokens committed to in-flight steps, not just tokens spent (Q70): a
 * concurrent step reports usage only on `message_end`, so four lanes would otherwise pass
 * the same pre-check and breach the ceiling. Each step reserves its worst case, clamped to
 * what is left, and the clamp becomes the step's effective per-call ceiling - visible in
 * the envelope as `tokens=N/maxTokens`.
 */
export async function executePlan(plan: AgentPlan, deps: DispatchDeps): Promise<ExecutionResult> {
  const outcomes: BriefOutcome[] = [];

  /**
   * Session-level spend: the sum of tokens from every finished step, across every call.
   * Shared through `deps.sessionCounter` so a second call cannot reset the ceiling and a
   * background job and a foreground call count against the same total (Q32/Q37/Q65).
   * Kept separate from each child's own counter so a `tasks[]`/`chain[]` step cannot spend
   * another child's budget (individual counters per child).
   */
  const sessionCounter: SessionCounter = deps.sessionCounter ?? { state: emptyBudget(), reserved: 0 };
  const sessionSpend = sessionCounter.state;
  /** The shared reservation counter, defaulted once so every read is a number. */
  const reserved = (): number => sessionCounter.reserved ?? 0;
  if (sessionCounter.reserved === undefined) sessionCounter.reserved = 0;

  const runStep = async (step: AgentStep, task: string, index: number): Promise<BriefOutcome | { refused: string }> => {
    const agent = deps.resolveAgent(step.agent);
    if (agent === undefined) {
      return {
        label: step.label,
        status: "error",
        tokens: 0,
        maxTokens: 0,
        cost: undefined,
        contextPercent: undefined,
        sessionFile: undefined,
        text: `unknown agent "${step.agent}"`,
      };
    }

    // Precedence: step > call > agent > global (Q78). The step's own ceiling is the most
    // specific, so it is the `call` layer; passing it as `global` let a plan-level ceiling
    // override it, and a step with only `maxCostUsd` got a 0-token ceiling.
    const callLimits = resolveBudget(
      DEFAULT_CALL_BUDGET,
      { maxTokens: agent.maxTokens, maxCostUsd: agent.maxCostUsd },
      {
        maxTokens: step.maxTokens ?? plan.maxTokens,
        maxCostUsd: step.maxCostUsd ?? plan.maxCostUsd,
      },
    );

    // Protect against the model self-imposing a maxTokens without explicit opt-in.
    // A call- or step-level ceiling requires either a session ceiling
    // (--agent-max-tokens) or an agent frontmatter max_tokens; otherwise the model
    // may be limiting itself without the user's knowledge.
    if (
      callLimits.maxTokens !== UNLIMITED &&
      deps.sessionLimits.maxTokens === UNLIMITED &&
      agent.maxTokens === undefined
    ) {
      return {
        refused: `maxTokens ${callLimits.maxTokens} set without session ceiling or agent max_tokens; refusing to self-impose a budget. Set --agent-max-tokens or max_tokens in the agent frontmatter to opt in.`,
      };
    }

    // Individual counter for this child: its spend never touches another child's budget.
    const childCounter: SessionCounter = { state: emptyBudget(), reserved: 0 };

    // The ceiling is checked against spent + reserved, never spent alone (Q70).
    // `sessionSpend` is the session-level total of finished steps; `sessionReserved`
    // counts tokens committed to in-flight steps (Q70). This step's own reservation is
    // added after the check, matching the old behavior where all parallel steps saw the
    // same pre-reservation state (their own reservation didn't shrink their own ceiling).
    const verdict = checkSessionBudget(sessionSpend, deps.sessionLimits, reserved());
    if (!verdict.allowed) return { refused: verdict.reason! };

    const remaining = deps.sessionLimits.maxTokens - sessionSpend.tokens - reserved();
    if (remaining < CHILD_FIXED_COST_TOKENS) {
      return {
        refused: `session budget exhausted: ${remaining} tokens left, below the ${CHILD_FIXED_COST_TOKENS}-token child fixed cost (${MAX_TOKENS_FLAG}); refusing to start`,
      };
    }

    // Now reserve this step's fixed cost so concurrent siblings see it and cannot all
    // pass the same pre-check. The reservation is released after the step finishes —
    // even when the step throws, so a failed child cannot leak session headroom (Q70).
    const reservedBefore = reserved();
    sessionCounter.reserved = reservedBefore + CHILD_FIXED_COST_TOKENS;

    // The child's own enforcement ceiling: its limit clamped to what the session has left.
    // The *reservation* is only the child fixed cost (Q78) — siblings are not blocked from
    // starting by one child's full ceiling.
    const effectiveMaxTokens = Math.min(callLimits.maxTokens, remaining);
    const effectiveCallLimits: BudgetScope = { ...callLimits, maxTokens: effectiveMaxTokens };

    // Resolve the confinement level for this step (Q-confinement).
    // Precedence: step > call > agent > pi-confinement extension (deps.confinementLevel).
    // Symmetric with `model` (Q95) and `maxTokens` (Q78).
    const effectiveConfinement =
      step.confinement ?? plan.confinement ?? agent.confinement ?? deps.confinementLevel;

    // `kernel` requires explicit human approval: the --agent-allow-kernel flag, the
    // `agentAllowKernel` setting, an agent with `confinement: kernel` (option B: the
    // agent's author already opted into the real process boundary), or a UI confirmation
    // in the main session. Without any of those, the step is refused with a message
    // naming the flag. A headless child has no one to ask (Q105), so it gets the refusal.
    if (effectiveConfinement === "kernel") {
      if (deps.allowKernel === true) {
        // The flag or the settings.json setting is set; kernel is approved.
      } else if (agent.confinement === "kernel") {
        // The agent itself declared kernel confinement; its author opted in (Q-confinement, option B).
      } else if (deps.confirmKernel !== undefined) {
        // Main session with a UI: ask the human.
        const approved = await deps.confirmKernel(step);
        if (!approved) {
          return {
            label: step.label,
            status: "error",
            tokens: 0,
            maxTokens: 0,
            cost: undefined,
            contextPercent: undefined,
            sessionFile: undefined,
            text: `kernel confinement refused: the human declined the confirmation dialog (set --agent-allow-kernel or agentAllowKernel to pre-approve)`,
          };
        }
      } else {
        // No flag, no setting, no agent-level opt-in, no UI: refuse.
        return {
          label: step.label,
          status: "error",
          tokens: 0,
          maxTokens: 0,
          cost: undefined,
          contextPercent: undefined,
          sessionFile: undefined,
          text: `kernel confinement requires --agent-allow-kernel or agentAllowKernel=true (kernel is the real process boundary and is slower than policy); set one of those to approve, or lower the level to policy`,
        };
      }
    }

    const runChildStep = async (): Promise<RunOutcome> => {
      // The resume path belongs to one step: the one at `resumedStepIndex` (Q74). Steps
      // before it are skipped by the caller; steps after it start fresh.
      const resumePath =
        plan.resume !== undefined && index === (plan.resumedStepIndex ?? 0) ? plan.resume : undefined;
      // The effective model for this step: step > call > agent > parent (Q95). The agent
      // and parent layers are resolved inside `createClient`; this is the explicit layer.
      const effectiveModel = step.model ?? plan.model;
      // Effective skills for this step: union of call-level and step-level (agent-level
      // is unioned inside planSkills via deps.skillPointers) (Q67).
      const callSkills =
        step.skills === undefined ? plan.skills : unionStringArrays(plan.skills, step.skills);
      const noSkills = deps.noSkills?.(agent, callSkills) ?? false;
      const { client, confinementLevel } = await deps.createClient(
        agent,
        effectiveModel,
        noSkills,
        effectiveConfinement,
      );
      // Live token count for this step, accumulated as each turn's usage arrives.
      let stepLiveTokens = 0;
      return await deps.runChild({
        agent,
        task,
        cwd: deps.cwd,
        callLimits: effectiveCallLimits,
        sessionLimits: deps.sessionLimits,
        counter: childCounter,
        ...(confinementLevel === undefined ? {} : { confinementLevel }),
        ...(plan.timeoutMs === undefined ? {} : { timeoutMs: plan.timeoutMs }),
        ...(deps.signal === undefined ? {} : { signal: deps.signal }),
        ...(resumePath === undefined ? {} : { resume: resumePath }),
        ...(plan.context === undefined ? {} : { context: plan.context }),
        ...(effectiveModel === undefined ? {} : { model: effectiveModel }),
        client,
        skillPointers: deps.skillPointers(agent, callSkills),
        onUsage: (usage) => {
          // Same formula as the authoritative counter (`usageTokens`), so a host that omits
          // `totalTokens` cannot turn the live figure into `NaN`.
          stepLiveTokens += usageTokens(usage);
          deps.onUsage?.(step.label, stepLiveTokens, index, plan.steps.length);
        },
      });
    };

    // Serialize writer steps in tasks[] to prevent two children with write/edit/bash
    // racing in the same tree (Q50). Non-writer steps keep full concurrency.
    // `next` is captured locally: after the `await` below, other steps may have already
    // advanced the module-level `writerLock`, so re-reading it would make every step
    // await the newest chain and get the last step's outcome.
    let run: RunOutcome;
    try {
      run = await withReservation(childCounter, CHILD_FIXED_COST_TOKENS, async () => {
        if (isWriterStep(step, agent)) {
          const previous = writerLock;
          const next = previous.then(runChildStep);
          // Keep the chain alive if this step rejects: a failed spawn must not block later writers.
          writerLock = next.catch(() => undefined);
          await previous.catch(() => undefined);
          return next;
        }
        return runChildStep();
      });
    } finally {
      sessionCounter.reserved = reservedBefore;
    }
    // Fold this step's spend into the session total.
    sessionSpend.tokens += run.tokens;
    sessionSpend.turns += 1;
    if (run.cost === undefined) {
      // One child without a usable cost makes the session total unknown, not a partial sum.
      sessionSpend.cost = undefined;
      sessionSpend.costBasis = "unavailable";
    } else if (sessionSpend.costBasis !== "unavailable") {
      sessionSpend.cost = (sessionSpend.cost ?? 0) + run.cost;
    }

    // Where the ceiling came from: call/step args, agent frontmatter, session flag, or none.
    let budgetSource: "call" | "session" | "agent" | "none" = "none";
    if (step.maxTokens !== undefined || plan.maxTokens !== undefined) {
      budgetSource = "call";
    } else if (agent.maxTokens !== undefined) {
      budgetSource = "agent";
    } else if (deps.sessionLimits.maxTokens !== UNLIMITED) {
      budgetSource = "session";
    }

    return toOutcome(
      step,
      run,
      effectiveMaxTokens,
      // No session ceiling means no headroom figure: `Infinity - tokens` would print
      // `left=Infinity`, which is noise, not a number (Q84).
      deps.sessionLimits.maxTokens === UNLIMITED
        ? undefined
        : Math.max(0, deps.sessionLimits.maxTokens - sessionSpend.tokens - reserved()),
      budgetSource,
    );
  };

  if (plan.mode === "chain") {
    let previous = "";
    const startIndex = plan.resumedStepIndex ?? 0;
    for (const [index, step] of plan.steps.entries()) {
      // Steps before the resumed one already ran; their output lives in the resumed
      // session, so `previous` stays empty and the session supplies the context (Q74).
      if (index < startIndex) continue;
      const task = previous === "" ? step.task : `${step.task}\n\nPrevious step output:\n${previous}`;
      const result = await runStep(step, task, index);
      if ("refused" in result) return { outcomes, refused: result.refused, sessionState: sessionSpend };
      outcomes.push(result);
      deps.onStep?.(result, outcomes.length - 1, plan.steps.length);
      previous = result.text;
      // The caller stopped the run: starting the next step would spend tokens on work
      // nobody is waiting for (Q76).
      if (deps.signal?.aborted === true) break;
    }
    return { outcomes, sessionState: sessionSpend };
  }

  const startIndex = plan.resumedStepIndex ?? 0;
  const pending = plan.steps
    .map((step, index) => ({ step, index }))
    .filter(({ index }) => index >= startIndex);
  const results = await pool(pending, deps.maxConcurrent ?? MAX_CONCURRENT, async ({ step, index }) => {
    const result = await runStep(step, step.task, index);
    if (!("refused" in result)) deps.onStep?.(result, index, plan.steps.length);
    return result;
  });
  for (const result of results) {
    if ("refused" in result) return { outcomes, refused: result.refused, sessionState: sessionSpend };
    outcomes.push(result);
  }
  return { outcomes, sessionState: sessionSpend };
}

/** Union of two optional string arrays, deduped. Returns `undefined` when both are absent. */
function unionStringArrays(a: string[] | undefined, b: string[] | undefined): string[] | undefined {
  if (a === undefined && b === undefined) return undefined;
  return [...new Set([...(a ?? []), ...(b ?? [])])];
}

/** Turn a plain task text into the one-field object `planBrief` requires. */
function asTaskObject(entry: unknown): unknown {
  if (typeof entry === "string" && entry.trim() !== "") return { task: entry.trim() };
  return entry;
}

/**
 * Normalize a `tasks`/`chain` value: a JSON string is parsed, then every plain string in the
 * array becomes `{task: "<text>"}`. A non-array, a non-JSON string, or an array that needs
 * no changes is returned untouched.
 */
function normalizeStepList(value: unknown): unknown {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed.startsWith("[")) return value;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return value;
    }
    if (!Array.isArray(parsed)) return value;
    // A successfully parsed JSON string always becomes an array, even when no element
    // needed rewriting — the caller needs to know a repair happened.
    return parsed.map(asTaskObject);
  }
  if (Array.isArray(value)) {
    const normalized = value.map(asTaskObject);
    // Return the original when nothing changed, so callers can detect "no repair needed".
    return normalized.every((entry, index) => entry === value[index]) ? value : normalized;
  }
  return value;
}

/**
 * Repair a JSON-encoded array before schema validation.
 *
 * Models sometimes emit a nested array as a JSON string, or a bare list of task texts
 * instead of `{task: "..."}` objects. Pi's coercion layer turns numeric strings into
 * numbers and a single value into a one-item array, but it does not parse JSON text, and
 * validation runs before `execute` — so without this the model sees
 * `tasks.0: expected object, got string` and cannot recover. Runs in `prepareArguments`,
 * which keeps the public schema strict (docs/extensions.md: "Keep the public schema strict").
 *
 * Only the three array fields are touched. A string that does not parse to an array is left
 * alone, so validation reports `tasks: expected array, got string` — a message that names the
 * field and the expected type, unlike the index-into-a-string message it replaces.
 */
export function normalizeToolArgs(input: unknown): unknown {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return input;
  const args = input as Record<string, unknown>;
  let changed = false;
  const next: Record<string, unknown> = { ...args };
  for (const field of ["tasks", "chain", "skills"] as const) {
    const value = next[field];
    if (field === "skills") {
      if (typeof value !== "string") continue;
      const trimmed = value.trim();
      if (!trimmed.startsWith("[")) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!Array.isArray(parsed)) continue;
      next[field] = parsed;
      changed = true;
      continue;
    }
    // tasks / chain
    const normalized = normalizeStepList(value);
    if (normalized !== value) {
      next[field] = normalized;
      changed = true;
    }
  }
  return changed ? next : input;
}

/** Re-exported so `index.ts` does not need to know which module owns the accumulator. */
export type { BudgetState, SessionCounter };

/** Exported for testing: true when an agent could write to the filesystem. */
export { isWriterAgent };
