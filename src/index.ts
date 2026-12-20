/**
 * index.ts — wiring and lifecycle only. No logic of its own: every decision lives in a
 * module that can be tested without a host, and this file only connects them.
 *
 * It plays two roles, because the same extension is loaded in the parent and in the child:
 *
 *   Parent — registers the `brief` tool and the `/agents` command, owns the session budget
 *            and the mention cache, and hands the permission rules to each child.
 *   Child  — when `PI_AGENT_BRIEF_RULES` is set, reads the rules at `session_start` and
 *            enforces them in the `tool_call` hook.
 *
 * The child role is why `readRulesFile` treats a set-but-unreadable variable as an error:
 * a child that silently ran with no rules would be a permission bypass.
 */

import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import {
  getAgentDir,
  type AgentToolResult,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { discoverAgents, type AgentConfig } from "./agents.ts";
import {
  MAX_COST_FLAG,
  MAX_TOKENS_FLAG,
  UNLIMITED,
  ceilingOrNull,
  emptyBudget,
  formatCost,
  type BudgetScope,
} from "./budget.ts";
import { describeDecision, evaluatePermission, type PermissionRule } from "./permissions.ts";
import { appendBudget, appendChildUsage, appendJob, appendRun, readJobRecords, readRunRecords, restoreBudget, restoreJobs, summarizeRuns } from "./records.ts";
import { briefOutputSchema, formatResult, type BriefOutcome, type BriefStructured } from "./result.ts";
import {
  RULES_ENV,
  createClient,
  readRulesFile,
  runChild,
  splitModel,
} from "./runner.ts";
import { createMentionCache, discoverSkills, planSkills, PACKAGE_SKILLS_DIR } from "./skills.ts";
import { createLiveRegistry, liveListEntries, liveListText, manageLiveChild } from "./live.ts";
import { executePlan, isWriterAgent, MAX_CONCURRENT, MAX_CONCURRENT_FLAG, MAX_STEPS, planBrief, type DispatchDeps, type ExecutionResult } from "./tool.ts";
import { agentsListing, buildCatalog, createConversationStore, renderCall, renderResult, renderStepEntry, stepPreview, usageReport, type BriefDetails, type StepEntry } from "./ui.ts";

/** Read a numeric flag, ignoring anything that is not a positive number. */
function numericFlag(pi: ExtensionAPI, name: string): number | undefined {
  const raw = pi.getFlag(name);
  const value = typeof raw === "string" ? Number(raw) : typeof raw === "number" ? raw : undefined;
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** This package's entry point, resolved from this module, so the child loads the same code. */
const EXTENSION_ENTRY = fileURLToPath(new URL("../index.ts", import.meta.url));

/** The package's prompt templates, registered with the host via `resources_discover` (Q51). */
const PACKAGE_PROMPTS_DIR = fileURLToPath(new URL("../prompts", import.meta.url));

/**
 * The host's `JsonValue` has an index signature that `BriefStructured` deliberately does not:
 * a public interface with `[key: string]: ...` accepts any typo. The shape is JSON by
 * construction, so the cast is confined to this boundary.
 */
type StructuredContent = NonNullable<AgentToolResult<BriefDetails>["structuredContent"]>;

export default function briefExtension(pi: ExtensionAPI): void {
  const mentionCache = createMentionCache();
  const conversations = createConversationStore();
  /** Live children a human can watch and steer (Q82). Bounded; see `createLiveRegistry`. */
  const live = createLiveRegistry();

  let agents: AgentConfig[] = [];
  let sessionRules: PermissionRule[] = [];
  let rulesError: string | undefined;
  let lastUserPrompt = "";
  let childTemperature: number | undefined;
  let childSeed: number | undefined;
  const counter = { state: emptyBudget(), reserved: 0 };

  /** Background jobs: jobId -> outcome. Kept in memory for the lifetime of the extension. */
  interface BriefJob {
    status: "running" | "completed" | "failed" | "interrupted" | "cancelled";
    result?: BriefDetails;
    error?: string;
    steps: BriefOutcome[];
    /** Present on a job restored from the branch: the digest is not retained (Q72). */
    sessionFile?: string;
    label?: string;
    tokens?: number;
    cost?: number;
    /** Present while the job runs: `brief-result({ cancel: true })` aborts through it (Q77). */
    controller?: AbortController;
    /** The step labels this job owns, so a cancel clears only its widget rows (Q87). */
    labels?: string[];
  }
  /** Cap on in-memory background jobs to prevent unbounded growth. */
  const MAX_JOBS = 1000;

  const jobs = new Map<string, BriefJob>();

  /**
   * Finish a job unless the caller cancelled it (Q77). A cancelled job must not come back as
   * `completed` when its last child finally returns, so every completion path goes through here.
   */
  function settleJob(jobId: string, patch: BriefJob): boolean {
    if (jobs.get(jobId)?.status === "cancelled") return false;
    jobs.set(jobId, patch);
    return true;
  }

  function generateJobId(): string {
    return `brief-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  }

  const sessionLimits = (): BudgetScope => {
    // No ceiling by default (Q84): a run is bounded by what the caller sets, by the model's
    // context window, and by the caller's abort.
    const maxTokens = numericFlag(pi, MAX_TOKENS_FLAG) ?? UNLIMITED;
    const maxCostUsd = numericFlag(pi, MAX_COST_FLAG);
    return maxCostUsd === undefined ? { maxTokens } : { maxTokens, maxCostUsd };
  };

  pi.registerFlag(MAX_TOKENS_FLAG, {
    description: "Per-session token ceiling for brief (default unlimited)",
    type: "string",
  });
  pi.registerFlag(MAX_COST_FLAG, {
    description: "Per-session USD ceiling for brief, enforced only when the provider reports cost",
    type: "string",
  });
  pi.registerFlag(MAX_CONCURRENT_FLAG, {
    description: "Maximum concurrent brief children (default 4, ceiling 8)",
    type: "string",
  });

  /** Concurrency limit for `tasks[]`, from the flag, clamped to the step ceiling (Q10=b). */
  const concurrency = (): number => {
    const value = numericFlag(pi, MAX_CONCURRENT_FLAG);
    return value === undefined ? MAX_CONCURRENT : Math.min(value, MAX_STEPS);
  };

  pi.on("session_start", async (_event, ctx: ExtensionContext) => {
    agents = discoverAgents(ctx.cwd, getAgentDir()).agents;
    // A new session has no live children: the old session's tool calls are gone, and a
    // stale entry would list a client that `runChild` already stopped (Q82).
    live.clear();
    // The widget belongs to the previous session; clear it and its ticker (Q87).
    uiContext = ctx;
    clearStepWidget();

    // Child role: the parent left rules behind for us.
    const handoff = readRulesFile(process.env[RULES_ENV]);
    if (handoff !== undefined) {
      if ("error" in handoff) {
        rulesError = handoff.error;
        sessionRules = [];
      } else {
        rulesError = undefined;
        sessionRules = handoff.file.rules;
      }

      // Child role: temperature/seed are passed by the parent via env (Q49).
      const rawTemp = process.env.PI_AGENT_BRIEF_TEMPERATURE;
      const rawSeed = process.env.PI_AGENT_BRIEF_SEED;
      if (rawTemp !== undefined) {
        const t = Number(rawTemp);
        if (Number.isFinite(t) && t >= 0 && t <= 2) childTemperature = t;
      }
      if (rawSeed !== undefined) {
        const s = Number(rawSeed);
        if (Number.isFinite(s) && Number.isInteger(s) && s >= 0) childSeed = s;
      }
    }

    // Parent role: recover the session budget from the branch, never from message sums.
    const restored = restoreBudget(ctx.sessionManager.getBranch() as never);
    if ("error" in restored) {
      // A corrupt record means the spend is unknown. Refusing is the only safe answer.
      rulesError = restored.error;
    } else {
      counter.state = restored.state;
    }

    // Parent role: recover background jobs from the branch (Q72). A job recorded as
    // `running` was cut off by the restart and is reported as `interrupted`.
    for (const record of restoreJobs(readJobRecords(ctx.sessionManager.getBranch() as never))) {
      jobs.set(record.jobId, {
        status: record.status,
        steps: [],
        ...(record.sessionFile === undefined ? {} : { sessionFile: record.sessionFile }),
        ...(record.label === undefined ? {} : { label: record.label }),
        ...(record.tokens === undefined ? {} : { tokens: record.tokens }),
        ...(record.cost === undefined ? {} : { cost: record.cost }),
        ...(record.error === undefined ? {} : { error: record.error }),
      });
    }
  });

  // Child role: force the agent's temperature/seed on the provider payload (Q49).
  // Registered once at factory level, so repeated `session_start` (reload, new, resume)
  // never stacks duplicate handlers. In the parent role both values stay undefined and
  // the payload passes through untouched.
  pi.on("before_provider_request", async (event) => {
    if (childTemperature === undefined && childSeed === undefined) return;
    const payload = event.payload as Record<string, unknown>;
    if (childTemperature !== undefined) payload.temperature = childTemperature;
    if (childSeed !== undefined) payload.seed = childSeed;
    return payload;
  });

  // The host discovers package-shipped resources via `resources_discover` (Q51):
  // `/implement-and-review` and the `review-checklist` skill work without any `.pi/` copy.
  pi.on("resources_discover", async () => ({
    promptPaths: [PACKAGE_PROMPTS_DIR],
    skillPaths: [PACKAGE_SKILLS_DIR],
  }));

  pi.on("before_agent_start", async (event) => {
    // Only a user message can name a manual skill; a custom message carries no prompt text.
    if (event.messageType === "user") {
      lastUserPrompt = event.prompt;
      mentionCache.setPrompt(event.prompt);
    }
    // Tell the model which subagents it can launch (Q75). Skills are already listed
    // natively by Pi's `<skills>` section; this section adds the agents and the
    // connection to `brief({skills: [...]})`. Pi diffs sections, so an unchanged
    // catalog costs nothing after the first turn.
    const catalog = buildCatalog(agents);
    if (catalog !== "") event.systemPromptOptions.sections["brief_catalog"] = catalog;
  });

  // Child role: the fine level of enforcement (Q17).
  pi.on("tool_call", async (event) => {
    if (rulesError !== undefined) {
      return { block: true, reason: `permission rules are unusable: ${rulesError}` };
    }
    if (sessionRules.length === 0) return;

    const input = event.input as Record<string, unknown>;
    const path = typeof input.path === "string" ? input.path : undefined;
    const command = typeof input.command === "string" ? input.command : undefined;
    const resource = path ?? command;
    if (resource === undefined) return;

    const decision = evaluatePermission(sessionRules, {
      action: event.toolName,
      resource,
      kind: path !== undefined ? "path" : "command",
      cwd: process.cwd(),
    });
    if (decision.effect === "deny") {
      return { block: true, reason: describeDecision(decision, {
        action: event.toolName,
        resource,
        kind: path !== undefined ? "path" : "command",
        cwd: process.cwd(),
      }) };
    }
  });

  pi.registerCommand("agents", {
    description: "List the agents available to brief",
    handler: async (_args, ctx) => {
      ctx.ui.notify(agentsListing(agents), "info");
    },
  });

  // One display block per child (Q80). A custom entry renders in the transcript but never
  // enters the LLM context, so the four children of a `tasks[]` call stop looking like one
  // message without paying for the digest twice.
  pi.registerEntryRenderer<StepEntry>("brief-step", renderStepEntry);

  /** Turn a finished step into the display block's data. */
  function stepEntry(outcome: BriefOutcome): StepEntry {
    const { preview, previewTruncated } = stepPreview(outcome.text);
    return {
      label: outcome.label,
      status: outcome.status,
      tokens: outcome.tokens,
      maxTokens: ceilingOrNull(outcome.maxTokens),
      cost: outcome.cost,
      contextPercent: outcome.contextPercent,
      sessionFile: outcome.sessionFile,
      sessionRemaining: outcome.sessionRemaining,
      preview,
      previewTruncated,
      ...(outcome.budgetReason === undefined ? {} : { budgetReason: outcome.budgetReason }),
    };
  }

  // The read surface for the spend the extension already records (Q71). Reads the durable
  // branch, not memory, so it survives compaction and a restart.
  pi.registerCommand("brief-usage", {
    description: "Show the session spend and the remaining brief budget",
    handler: async (_args, ctx) => {
      const records = readRunRecords(ctx.sessionManager.getBranch() as never);
      const limits = sessionLimits();
      ctx.ui.notify(
        usageReport(summarizeRuns(records), {
          tokens: counter.state.tokens,
          maxTokens: limits.maxTokens,
          cost: counter.state.cost,
          ...(limits.maxCostUsd === undefined ? {} : { maxCostUsd: limits.maxCostUsd }),
        }),
        "info",
      );
    },
  });

  /**
   * Active steps and jobs: a live view of what `brief` is doing right now.
   * Populated by `onStepStart`/`onStepEnd` and by the background job lifecycle.
   */
  interface ActiveStep {
    label: string;
    agent: string;
    status: "running" | "done";
    startedAt: number;
    /** Tokens spent so far (0 while running, final value once done). */
    tokens?: number;
    /** Context fill in percent, from the child's `getSessionStats()` once done. */
    contextPercent?: number;
  }
  const activeSteps = new Map<string, ActiveStep>();
  const activeJobs = new Map<string, { label?: string; startedAt: number; status: "running" }>();

  /** The widget key: one row per running or finished child (Q87). */
  const STEP_WIDGET_KEY = "brief-steps";
  /** The context the widget is drawn into; refreshed on `session_start` and `execute`. */
  let uiContext: ExtensionContext | undefined;
  let stepTicker: ReturnType<typeof setInterval> | undefined;

  function onStepStart(label: string, agent: string): void {
    activeSteps.set(label, { label, agent, status: "running", startedAt: Date.now() });
  }

  function onStepEnd(
    label: string,
    tokens?: number,
    contextPercent?: number,
  ): void {
    const step = activeSteps.get(label);
    if (step === undefined) return;
    activeSteps.set(label, {
      ...step,
      status: "done",
      tokens,
      ...(contextPercent === undefined ? {} : { contextPercent }),
    });
  }

  /** Stop the widget ticker; safe to call when it is not running. */
  function stopStepTicker(): void {
    if (stepTicker !== undefined) {
      clearInterval(stepTicker);
      stepTicker = undefined;
    }
  }

  /**
   * Draw the live step list: one row per child, running first, so four children are four
   * rows from the moment they start (Q87). The transcript blocks (Q80) are the result view;
   * this is the launch view. It is a widget, not a message, so it costs no context tokens.
   */
  function renderStepWidget(): void {
    const ctx = uiContext;
    if (ctx === undefined || !ctx.hasUI) return;
    const steps = [...activeSteps.values()];
    if (steps.length === 0) {
      try {
        ctx.ui.setWidget(STEP_WIDGET_KEY, undefined);
      } catch {
        // The session is gone; the next session_start installs a fresh context.
      }
      return;
    }
    const limits = sessionLimits();
    const session =
      limits.maxTokens === UNLIMITED
        ? `session ${counter.state.tokens} tokens`
        : `session ${counter.state.tokens}/${limits.maxTokens} tokens`;
    const rows = [`brief · ${session}`];
    for (const step of steps.filter((entry) => entry.status === "running")) {
      const seconds = Math.max(0, Math.floor((Date.now() - step.startedAt) / 1000));
      rows.push(`▸ ${step.label} (${step.agent}) · ${seconds}s`);
    }
    for (const step of steps.filter((entry) => entry.status === "done")) {
      const tokens = step.tokens === undefined ? "" : ` · ${step.tokens} tokens`;
      rows.push(`✓ ${step.label}${tokens}`);
    }
    try {
      ctx.ui.setWidget(STEP_WIDGET_KEY, rows);
    } catch {
      // A redraw must never throw into a tool call.
    }
  }

  /** Start the widget ticker while at least one step runs; it stops itself when none do. */
  function startStepTicker(): void {
    if (stepTicker !== undefined) return;
    stepTicker = setInterval(() => {
      renderStepWidget();
      if (![...activeSteps.values()].some((step) => step.status === "running")) stopStepTicker();
    }, PROGRESS_TICK_MS);
    stepTicker.unref?.();
  }

  /**
   * Remove the given steps (or all of them) and redraw. A background job clears only its
   * own labels, so another job's rows survive (Q87).
   */
  function clearStepWidget(labels?: readonly string[]): void {
    if (labels === undefined) activeSteps.clear();
    else for (const label of labels) activeSteps.delete(label);
    if (![...activeSteps.values()].some((step) => step.status === "running")) stopStepTicker();
    renderStepWidget();
  }

  /** How often the live progress ticker fires while steps run (ms). */
  const PROGRESS_TICK_MS = 2000;

  /** Render a one-line progress summary from the current active steps/jobs. */
  function renderProgressText(): string {
    const limits = sessionLimits();
    const left =
      limits.maxTokens === UNLIMITED
        ? "no ceiling"
        : `${Math.max(0, limits.maxTokens - counter.state.tokens)} left`;
    const running = [...activeSteps.values()].filter((s) => s.status === "running");
    const parts: string[] = [];
    if (running.length > 0) {
      parts.push(`${running.length} agent(s) running`);
      for (const step of running) {
        const forMs = Math.floor((Date.now() - step.startedAt) / 1000);
        parts.push(`${step.label} (${step.agent}): ${forMs}s`);
      }
    } else {
      parts.push("no agents running");
    }
    parts.push(
      `session ${counter.state.tokens}${limits.maxTokens === UNLIMITED ? "" : `/${limits.maxTokens}`} tokens (${left})`,
    );
    if (activeJobs.size > 0) parts.push(`${activeJobs.size} background job(s)`);
    return `brief progress — ${parts.join("; ")}`;
  }

  pi.registerCommand("brief-progress", {
    description: "Show active brief jobs and steps with their token spend",
    handler: async (_args, ctx) => {
      const limits = sessionLimits();
      const left =
        limits.maxTokens === UNLIMITED
          ? "no ceiling"
          : `${Math.max(0, limits.maxTokens - counter.state.tokens)} left`;
      const lines: string[] = [];
      lines.push(
        `brief progress — session ${counter.state.tokens}${limits.maxTokens === UNLIMITED ? "" : `/${limits.maxTokens}`} tokens (${left})`,
      );

      const runningSteps = [...activeSteps.values()].filter((s) => s.status === "running");
      if (runningSteps.length > 0) {
        lines.push(`  ${runningSteps.length} agent(s) running:`);
        for (const step of runningSteps) {
          const forMs = Math.floor((Date.now() - step.startedAt) / 1000);
          const ctx = step.contextPercent === undefined ? "" : `, ctx=${Math.round(step.contextPercent)}%`;
          lines.push(`    ${step.label} (${step.agent}) — ${forMs} s${step.tokens === undefined ? "" : `, ${step.tokens} tokens`}${ctx}`);
        }
      } else {
        lines.push("  no agents running");
      }

      if (activeJobs.size > 0) {
        lines.push(`  ${activeJobs.size} background job(s) running:`);
        for (const [jobId, job] of activeJobs) {
          const forMs = Math.floor((Date.now() - job.startedAt) / 1000);
          lines.push(`    ${jobId} (${job.label ?? "(unnamed)"}) — ${forMs} s`);
        }
      }

      ctx.ui.notify(lines.join("\n"), "info");
    },
  });

  // The human's side of a run: watch a child, steer it, stop it, or pull its digest into
  // the main session (Q82/Q83). A child is reachable while `runChild` is awaiting it.
  pi.registerCommand("brief-live", {
    description: "Watch and steer a running brief child",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) {
        ctx.ui.notify("brief: /brief-live needs an interactive UI", "warning");
        return;
      }
      const children = live.list();
      if (children.length === 0) {
        ctx.ui.notify(liveListText(children, Date.now()), "info");
        return;
      }

      // Read the running children's stats before listing them, so the selector shows the
      // tokens spent so far instead of the value from the last finished step (Q85).
      await Promise.allSettled(
        children
          .filter((child) => child.status === "running")
          .map(async (child) => {
            try {
              const stats = await child.client.getSessionStats();
              child.tokens = stats.tokens?.total;
              child.contextPercent = stats.contextUsage?.percent ?? undefined;
              child.sessionFile = stats.sessionFile;
            } catch {
              // The child finished between the listing and the read; keep the last value.
            }
          }),
      );

      const entries = liveListEntries(children, Date.now());
      const choice = await ctx.ui.select(
        "Live brief children",
        entries.map((entry) => entry.line),
      );
      if (choice === undefined) return;
      const entry = entries.find((candidate) => candidate.line === choice);
      if (entry === undefined) return;
      await manageLiveChild(entry.child, {
        ui: ctx.ui,
        mode: ctx.mode,
        sendToMain: (text) => pi.sendUserMessage(text, { deliverAs: "followUp" }),
      });
    },
  });

  // The human's stop for a background job (Q85). A foreground run is stopped with Esc; a
  // background job outlives that signal, so it needs its own command.
  pi.registerCommand("brief-cancel", {
    description: "Cancel a running background brief job",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) {
        ctx.ui.notify("brief: /brief-cancel needs an interactive UI", "warning");
        return;
      }
      const running = [...jobs.entries()].filter(([, job]) => job.status === "running");
      if (running.length === 0) {
        ctx.ui.notify("brief: no background jobs are running", "info");
        return;
      }

      const label = ([jobId, job]: [string, BriefJob]): string =>
        `${jobId} (${job.label ?? "unnamed"})`;
      const choice = await ctx.ui.select("Cancel a background job", [
        ...running.map(label),
        "cancel all",
      ]);
      if (choice === undefined) return;

      const targets = choice === "cancel all" ? running : running.filter((entry) => label(entry) === choice);
      for (const [jobId, job] of targets) {
        job.controller?.abort();
        job.status = "cancelled";
        delete job.controller;
        activeJobs.delete(jobId);
        clearStepWidget(job.labels);
        appendJob(pi, { jobId, status: "cancelled", at: Date.now() });
      }
      ctx.ui.notify(`brief: cancelled ${targets.length} job(s)`, "info");
    },
  });

  pi.registerTool({
    name: "brief",
    label: "Brief",
    description:
      "Delegate a task to an isolated Pi session and get a bounded digest back. Every run reports exact token and cost figures; a ceiling is opt-in. " +
      "Available agents: scout (read-only codebase exploration), worker (general-purpose default, no domain), reviewer (read-only code review). " +
      "Use /agents to list all available agents.",
    parameters: Type.Object({
      agent: Type.Optional(Type.String({ description: "Agent name. Defaults to worker." })),
      task: Type.Optional(Type.String({ description: "The task for one child." })),
      tasks: Type.Optional(
        Type.Array(
          Type.Object(
            {
              agent: Type.Optional(Type.String()),
              task: Type.String(),
              label: Type.Optional(Type.String()),
              writes: Type.Optional(
                Type.Boolean({
                  description: "True if the step may write; false runs it in parallel with other steps.",
                }),
              ),
              skills: Type.Optional(
                Type.Array(Type.String(), {
                  description: "Skills for this step only; unioned with agent and call-level skills.",
                }),
              ),
              maxTokens: Type.Optional(
                Type.Number({
                  description:
                    "Per-child token ceiling; overrides the call-level ceiling. The child gets one grace turn to wrap up, so the final figure can exceed it. Omit for unlimited.",
                }),
              ),
              maxCostUsd: Type.Optional(
                Type.Number({ description: "Per-child USD ceiling; overrides the call-level ceiling." }),
              ),
            },
            { required: ["task"] },
          ),
          { description: "Independent tasks, up to 8, four at a time." },
        ),
      ),
      chain: Type.Optional(
        Type.Array(
          Type.Object(
            {
              agent: Type.Optional(Type.String()),
              task: Type.String(),
              label: Type.Optional(Type.String()),
              skills: Type.Optional(
                Type.Array(Type.String(), {
                  description: "Skills for this step only; unioned with agent and call-level skills.",
                }),
              ),
              maxTokens: Type.Optional(
                Type.Number({
                  description:
                    "Per-child token ceiling; overrides the call-level ceiling. The child gets one grace turn to wrap up, so the final figure can exceed it. Omit for unlimited.",
                }),
              ),
              maxCostUsd: Type.Optional(
                Type.Number({ description: "Per-child USD ceiling; overrides the call-level ceiling." }),
              ),
            },
            { required: ["task"] },
          ),
          { description: "Sequential steps; each sees the previous step's output." },
        ),
      ),
      skills: Type.Optional(Type.Array(Type.String(), { description: "Skills to arm." })),
      maxTokens: Type.Optional(
        Type.Number({
          description:
            "Per-child token ceiling: every step gets this much, it is not a total for the call. Omit for unlimited; the session ceiling is the total.",
        }),
      ),
      maxCostUsd: Type.Optional(Type.Number({ description: "Per-call USD ceiling; omit for unlimited." })),
      timeoutMs: Type.Optional(
        Type.Number({ description: "Wall-clock checkpoint; the session survives for resume." }),
      ),
      resume: Type.Optional(
        Type.String({
          description:
            "Session file from a previous run; reopens it instead of starting fresh. With tasks[]/chain[], pair it with resumedStepIndex.",
        }),
      ),
      resumedStepIndex: Type.Optional(
        Type.Number({
          description:
            "Which step the resume path belongs to; steps before it are skipped. Defaults to 0.",
        }),
      ),
      context: Type.Optional(
        Type.String({
          description: "Call-scoped context prepended to the child prompt: task scope, check command, known facts.",
        }),
      ),
      background: Type.Optional(
        Type.Boolean({
          description: "Run in the background: returns a jobId immediately; use brief-result to collect the digest.",
        }),
      ),
    }),
    outputSchema: briefOutputSchema,
    promptSnippet: "brief: delegate to an isolated agent with a hard cost ceiling",
    promptGuidelines: [
      "Use brief when a task would flood the context with exploration or produce a large diff.",
      "Every brief call reports tokens and cost; check them before starting more work.",
      "Call /agents to see the full list of available agents before choosing one.",
    ],

    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const planned = planBrief(params);
      if ("error" in planned) {
        return {
          content: [{ type: "text", text: `brief: ${planned.error}` }],
          details: {},
          isError: true,
        };
      }
      const plan = planned.plan;
      const skills = discoverSkills(ctx.cwd, getAgentDir());
      // The widget is drawn into the current session's UI (Q87).
      uiContext = ctx;

      /**
       * Add the child's spend to the parent's totals (Q85). `appendUsage` is the host's
       * channel for usage the session's own messages do not carry, so the footer and
       * `/session` count the children too. The model is the child's own when the agent
       * sets one, otherwise the parent's.
       */
      function recordChildUsage(outcome: BriefOutcome): void {
        if (outcome.usage === undefined) return;
        const step = plan.steps.find((entry) => entry.label === outcome.label);
        const agent = step === undefined ? undefined : agents.find((entry) => entry.name === step.agent);
        const model =
          agent?.model ??
          (ctx.model === undefined ? undefined : `${ctx.model.provider}/${ctx.model.id}`);
        const { provider, model: modelId } = splitModel(model ?? "");
        appendChildUsage(pi, outcome.usage, provider, modelId, outcome.label);
      }

      /** Build dispatch deps with a custom onStep callback (no duplication between modes). */
      function makeDeps(onStep: (outcome: BriefOutcome) => void, abort?: AbortSignal): DispatchDeps {
        return {
          cwd: ctx.cwd,
          sessionLimits: sessionLimits(),
          counter,
          maxConcurrent: concurrency(),
          // A background job outlives the tool call that started it, so it is deliberately
          // not tied to that call's signal (Q76).
          ...(abort === undefined ? {} : { signal: abort }),
          resolveAgent: (name) => agents.find((agent) => agent.name === name),
          skillPointers: (agent, callSkills) =>
            planSkills(skills.skills, agent.skills, callSkills, lastUserPrompt).pointers,
          createClient: (agent) =>
            createClient(
              agent,
              ctx.cwd,
              {
                ...(ctx.model === undefined
                  ? {}
                  : { model: { provider: ctx.model.provider, model: ctx.model.id } }),
                ...(ctx.thinkingLevel === undefined ? {} : { thinking: ctx.thinkingLevel }),
              },
              EXTENSION_ENTRY,
            ),
          runChild,
          onStep,
          // The live view holds the same client `runChild` drives, so `steer`/`followUp`/
          // `abort`/`getMessages` act on the running child (Q82).
          onClient: (label, agent, client) => {
            live.add({ label, agent: agent.name, client, startedAt: Date.now(), status: "running" });
          },
          onClientEnd: (label) => {
            live.end(label);
          },
          now: () => Date.now(),
        };
      }

      // Background mode: start the execution as an unawaited promise and return a jobId
      // immediately. The caller collects the digest later with brief-result (Q69).
      if (params.background === true) {
        const jobId = generateJobId();
        const jobSteps: BriefOutcome[] = [];
        if (jobs.size >= MAX_JOBS) {
          const oldest = jobs.keys().next().value;
          if (oldest !== undefined) jobs.delete(oldest);
        }
        const controller = new AbortController();
        const pendingSteps = plan.mode === "single" ? [plan.steps[0]!] : plan.steps;
        jobs.set(jobId, {
          status: "running",
          steps: jobSteps,
          controller,
          labels: pendingSteps.map((step) => step.label),
        });
        appendJob(pi, { jobId, status: "running", at: Date.now() });

        // Mark all pending steps as running before execution starts.
        for (const step of pendingSteps) {
          onStepStart(step.label, step.agent);
        }
        renderStepWidget();
        startStepTicker();
        activeJobs.set(jobId, { label: plan.steps[0]?.label, startedAt: Date.now(), status: "running" });

        const bgDeps = makeDeps((outcome) => {
          jobSteps.push(outcome);
          const job = jobs.get(jobId);
          if (job) job.steps = jobSteps;
          onStepEnd(outcome.label, outcome.tokens, outcome.contextPercent);
          renderStepWidget();
          recordChildUsage(outcome);
          pi.appendEntry("brief-step", stepEntry(outcome));
        }, controller.signal);

        void (async () => {
          const labels = pendingSteps.map((step) => step.label);
          try {
            const result = await executePlan(plan, bgDeps);
            clearStepWidget(labels);
            if (result.refused !== undefined) {
              if (!settleJob(jobId, { status: "failed", error: result.refused, steps: jobSteps })) return;
              activeJobs.delete(jobId);
              appendJob(pi, { jobId, status: "failed", error: result.refused, at: Date.now() });
              return;
            }
            const blocks: string[] = [];
            const structured: BriefStructured[] = [];
            for (const outcome of result.outcomes) {
              const formatted = formatResult(outcome);
              blocks.push(formatted.content);
              structured.push(formatted.structuredContent);
              conversations.add({ label: outcome.label, text: outcome.text, at: Date.now() });
              appendRun(pi, {
                label: outcome.label,
                status: outcome.status,
                tokens: outcome.tokens,
                ...(outcome.cost === undefined ? {} : { cost: outcome.cost }),
                ...(outcome.sessionFile === undefined ? {} : { sessionFile: outcome.sessionFile }),
                at: Date.now(),
              });
            }
            appendBudget(pi, counter.state);
            const lastStructured = structured[structured.length - 1]!;
            const lastOutcome = result.outcomes[result.outcomes.length - 1]!;
            const finalStructured: BriefStructured =
              plan.mode === "single" ? lastStructured : { ...lastStructured, steps: structured };
            const details: BriefDetails = { ...finalStructured, text: lastOutcome.text };
            if (!settleJob(jobId, { status: "completed", result: details, steps: jobSteps })) return;
            activeJobs.delete(jobId);
            appendJob(pi, {
              jobId,
              status: "completed",
              label: lastOutcome.label,
              tokens: lastOutcome.tokens,
              ...(lastOutcome.cost === undefined ? {} : { cost: lastOutcome.cost }),
              ...(lastOutcome.sessionFile === undefined ? {} : { sessionFile: lastOutcome.sessionFile }),
              at: Date.now(),
            });
          } catch (error) {
            clearStepWidget(labels);
            if (!settleJob(jobId, { status: "failed", error: String(error), steps: jobSteps })) return;
            activeJobs.delete(jobId);
            appendJob(pi, { jobId, status: "failed", error: String(error), at: Date.now() });
          }
        })();

        return {
          content: [{ type: "text", text: `brief: job ${jobId} started (background)` }],
          details: {},
          structuredContent: { jobId, status: "accepted" },
        };
      }

      const completed: BriefOutcome[] = [];
      // Mark all pending steps as running before execution starts.
      const pendingSteps = plan.mode === "single" ? [plan.steps[0]!] : plan.steps;
      for (const step of pendingSteps) {
        onStepStart(step.label, step.agent);
      }
      renderStepWidget();
      startStepTicker();
      const deps = makeDeps((outcome) => {
        completed.push(outcome);
        onStepEnd(outcome.label, outcome.tokens, outcome.contextPercent);
        renderStepWidget();
        recordChildUsage(outcome);
        // The display block is appended for every finished step, whether or not the host
        // gave us `onUpdate`: it is the only per-child view of a `tasks[]` call (Q80).
        pi.appendEntry("brief-step", stepEntry(outcome));
        if (onUpdate === undefined) return;
        const blocks = completed.map((entry) => formatResult(entry).content);
        const latest = completed[completed.length - 1]!;
        const formatted = formatResult(latest);
        try {
          onUpdate({
            content: [{ type: "text", text: blocks.join("\n\n") }],
            details: { ...formatted.structuredContent, text: latest.text },
            structuredContent: formatted.structuredContent as unknown as StructuredContent,
          });
        } catch {
          // Progress is observability; a rendering failure must not lose the step's result.
        }
      }, signal);

      // Live progress ticker: updates the host while steps run, so the user sees what is
      // happening without calling /brief-progress (Q79).
      let progressTicker: ReturnType<typeof setInterval> | undefined;
      if (onUpdate !== undefined) {
        progressTicker = setInterval(() => {
          try {
            onUpdate({
              content: [{ type: "text", text: renderProgressText() }],
              details: {},
            });
          } catch {
            // Progress is observability; a rendering failure must not block execution.
          }
        }, PROGRESS_TICK_MS);
      }

      let result: ExecutionResult;
      try {
        result = await executePlan(plan, deps);
      } finally {
        if (progressTicker !== undefined) clearInterval(progressTicker);
        clearStepWidget();
      }

      if (result.refused !== undefined) {
        return {
          content: [{ type: "text", text: `brief: ${result.refused}` }],
          details: {},
          isError: true,
        };
      }

      const blocks: string[] = [];
      const structured: BriefStructured[] = [];
      for (const outcome of result.outcomes) {
        const formatted = formatResult(outcome);
        blocks.push(formatted.content);
        structured.push(formatted.structuredContent);
        conversations.add({ label: outcome.label, text: outcome.text, at: Date.now() });
        appendRun(pi, {
          label: outcome.label,
          status: outcome.status,
          tokens: outcome.tokens,
          ...(outcome.cost === undefined ? {} : { cost: outcome.cost }),
          ...(outcome.sessionFile === undefined ? {} : { sessionFile: outcome.sessionFile }),
          at: Date.now(),
        });
      }
      appendBudget(pi, counter.state);

      // Mark any steps still running as done (refusal or early return).
      for (const step of plan.steps) {
        const existing = activeSteps.get(step.label);
        if (existing?.status === "running") {
          const outcome = result.outcomes.find((o) => o.label === step.label);
          onStepEnd(step.label, outcome?.tokens, outcome?.contextPercent);
        }
      }

      const lastStructured = structured[structured.length - 1]!;
      const lastOutcome = result.outcomes[result.outcomes.length - 1]!;
      const finalStructured: BriefStructured =
        plan.mode === "single" ? lastStructured : { ...lastStructured, steps: structured };
      const details: BriefDetails = { ...finalStructured, text: lastOutcome.text };

      return {
        content: [{ type: "text", text: blocks.join("\n\n") }],
        details,
        structuredContent: finalStructured as unknown as StructuredContent,
      };
    },

    renderCall: (args, theme) =>
      renderCall(args, theme, (name) => {
        const agent = agents.find((entry) => entry.name === name);
        return agent === undefined ? true : isWriterAgent(agent);
      }),
    renderResult: (result, options, theme) => renderResult(result.details as BriefDetails, options.expanded, theme),
  });

  /** Collect the result of a background brief job (Q69). */
  pi.registerTool({
    name: "brief-result",
    label: "Brief Result",
    description:
      "Return the result of a background brief job started with `brief(background: true)`. " +
      "While the job runs, returns status \"running\"; when finished, returns the full digest. " +
      "Pass `cancel: true` to stop a running job.",
    parameters: Type.Object({
      jobId: Type.Optional(Type.String({ description: "Job id returned by a background brief call." })),
      cancel: Type.Optional(
        Type.Boolean({ description: "Stop a running job instead of collecting it." }),
      ),
    }),
    outputSchema: briefOutputSchema,

    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      const jobId = typeof params?.jobId === "string" ? params.jobId : undefined;
      if (jobId === undefined) {
        return {
          content: [{ type: "text", text: "brief-result: a jobId is required" }],
          details: {},
          isError: true,
        };
      }

      const job = jobs.get(jobId);
      if (job === undefined) {
        return {
          content: [{ type: "text", text: `brief-result: unknown job "${jobId}"` }],
          details: {},
          isError: true,
        };
      }

      // Cancel first: a job with no wall-clock ceiling otherwise runs until the budget stops
      // it, and a background job is not tied to the tool call's signal (Q76, Q77).
      if (params?.cancel === true) {
        if (job.status !== "running") {
          return {
            content: [{ type: "text", text: `brief: job ${jobId} is not running (${job.status})` }],
            details: {},
            isError: true,
            structuredContent: { jobId, status: job.status } as unknown as StructuredContent,
          };
        }
        job.controller?.abort();
        job.status = "cancelled";
        delete job.controller;
        activeJobs.delete(jobId);
        clearStepWidget(job.labels);
        appendJob(pi, { jobId, status: "cancelled", at: Date.now() });
        return {
          content: [
            {
              type: "text",
              text: `brief: job ${jobId} cancelled; ${job.steps.length} step(s) had finished`,
            },
          ],
          details: {},
          structuredContent: { jobId, status: "cancelled" } as unknown as StructuredContent,
        };
      }

      if (job.status === "running") {
        return {
          content: [{ type: "text", text: `brief: job ${jobId} is still running` }],
          details: {},
          structuredContent: { jobId, status: "running" } as unknown as StructuredContent,
        };
      }

      // Interrupted: the parent restarted mid-run, so nothing will ever finish it (Q72).
      if (job.status === "interrupted") {
        jobs.delete(jobId);
        const where = job.sessionFile === undefined ? "" : `; session=${job.sessionFile}`;
        return {
          content: [
            {
              type: "text",
              text: `brief: job ${jobId} was interrupted by a restart${where}`,
            },
          ],
          details: {},
          isError: true,
          structuredContent: {
            jobId,
            status: "interrupted",
            sessionFile: job.sessionFile ?? null,
          } as unknown as StructuredContent,
        };
      }

      // Cancelled: the caller stopped it, so there is no digest to hand back (Q77).
      if (job.status === "cancelled") {
        jobs.delete(jobId);
        return {
          content: [
            {
              type: "text",
              text: `brief: job ${jobId} was cancelled; ${job.steps.length} step(s) had finished`,
            },
          ],
          details: {},
          isError: true,
          structuredContent: { jobId, status: "cancelled" } as unknown as StructuredContent,
        };
      }

      // Completed or failed: hand back the result and drop the job from memory.
      jobs.delete(jobId);

      if (job.status === "failed") {
        return {
          content: [{ type: "text", text: `brief: job ${jobId} failed: ${job.error ?? "unknown error"}` }],
          details: {},
          isError: true,
          structuredContent: { jobId, status: "failed", error: job.error ?? "unknown error" } as unknown as StructuredContent,
        };
      }

      // A job restored from the branch has metadata but no digest (Q72): the child's own
      // session file holds the conversation, so point at it instead of pretending.
      if (job.result === undefined) {
        const where = job.sessionFile === undefined ? "" : `; session=${job.sessionFile}`;
        return {
          content: [
            {
              type: "text",
              text: `brief: job ${jobId} completed before the restart; digest not retained${where}`,
            },
          ],
          details: {},
          structuredContent: {
            jobId,
            status: "completed",
            sessionFile: job.sessionFile ?? null,
          } as unknown as StructuredContent,
        };
      }

      const result = job.result!;
      return {
        content: [{ type: "text", text: result.text ?? "" }],
        details: result,
        structuredContent: result as unknown as StructuredContent,
      };
    },
  });
}

/** Re-exported for the entry stub and for tests that need the flag names. */
export { MAX_COST_FLAG, MAX_TOKENS_FLAG, formatCost, appendChildUsage, type BriefOutcome };
