/**
 * index.ts — wiring and lifecycle only. No logic of its own: every decision lives in a
 * module that can be tested without a host, and this file only connects them.
 *
 * This is the internal wiring hub. The package entry is `../index.ts`, which re-exports
 * this factory; `package.json` -> `pi.extensions` points there, never here.
 *
 * It plays two roles, because the same extension is loaded in the parent and in the child:
 *
 *   Parent — registers the `agent` tool and the `/agents` command, owns the session budget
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
  type Skill,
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
import { appendBudget, appendChildUsage, appendJob, appendStepEntry, readJobRecords, restoreBudget } from "./records.ts";
import { agentToolOutputSchema, formatResult, type BriefOutcome, type BriefStructured } from "./result.ts";
import {
  RULES_ENV,
  createClient,
  readRulesFile,
  runChild,
  splitModel,
} from "./runner.ts";
import { createMentionCache, discoverSkills, planSkills, PACKAGE_SKILLS_DIR } from "./skills.ts";
import { executePlan, isWriterAgent, MAX_CONCURRENT, MAX_CONCURRENT_FLAG, MAX_STEPS, SYNC_FLAG, planBrief, type DispatchDeps, type ExecutionResult, type SessionCounter } from "./tool.ts";
import type { BriefDetails } from "./result.ts";
import { agentsListing, buildCatalog, jobReportText, renderCall, renderResult, renderStepEntry, stepPreview, type StepEntry } from "./ui.ts";
import { MAX_JOBS, type BriefJob, generateJobId, setJob, settleJob, getJob, deleteJob, getRunningJobs, jobsSize, deleteOldestJob, allJobs, restoreJobs, takeUnreported } from "./jobs.ts";
import { setUIContext, onStepStart, onStepEnd, setActiveJob, deleteActiveJob, markStepDoneIfRunning, clearStepWidget, startStepTicker, renderStepWidget, renderProgressText, setSessionLimits, setStepTokens, PROGRESS_TICK_MS } from "./live.ts";

/** Read a numeric flag, ignoring anything that is not a positive number. */
function numericFlag(pi: ExtensionAPI, name: string): number | undefined {
  const raw = pi.getFlag(name);
  const value = typeof raw === "string" ? Number(raw) : typeof raw === "number" ? raw : undefined;
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * The model a child should inherit (Q95).
 *
 * A virtual model (`api: "pi-virtual"`, e.g. `auto/effort` from `pi-thinking-shift`) is a
 * routing entry, not a provider: passing it to a child that does not load the router fails
 * with `Unknown provider "auto"`. The physical model that answered last is recorded on the
 * assistant message, so inherit that instead. When no assistant message exists yet, return
 * `undefined` and let the child use its own default.
 */
function inheritedModel(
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

/** This package's entry point, resolved from this module, so the child loads the same code. */
const EXTENSION_ENTRY = fileURLToPath(new URL("../index.ts", import.meta.url));

/** The package's prompt templates, registered with the host via `resources_discover` (Q51). */
const PACKAGE_PROMPTS_DIR = fileURLToPath(new URL("../prompts", import.meta.url));

/** The custom message type a finished background job pushes into the session (Q108). */
const JOB_MESSAGE_TYPE = "agent-job";
/** Jobs that finish close together are reported in one message, not one turn each. */
const WAKE_DEBOUNCE_MS = 200;

/**
 * The host's `JsonValue` has an index signature that `BriefStructured` deliberately does not:
 * a public interface with `[key: string]: ...` accepts any typo. The shape is JSON by
 * construction, so the cast is confined to this boundary.
 */
type StructuredContent = NonNullable<AgentToolResult<BriefDetails>["structuredContent"]>;

export default function agentExtension(pi: ExtensionAPI): void {
  const mentionCache = createMentionCache();
  let agents: AgentConfig[] = [];
  /** Skills discovered at `session_start`, so the catalog lists them without per-turn I/O. */
  let sessionSkills: Skill[] = [];
  /**
   * True in a child process: the parent spawns it with the rules env var set (Q43). A child
   * does not delegate, so it gets no agent catalog — that would only spend tokens per child
   * and tempt nested delegation.
   */
  let childRole = false;
  let sessionRules: PermissionRule[] = [];
  let rulesError: string | undefined;
  let lastUserPrompt = "";
  let childTemperature: number | undefined;
  let childSeed: number | undefined;
  /**
   * The session budget accumulator: one object for the whole parent session, restored from
   * the branch on `session_start` and shared by foreground calls and background jobs, so a
   * second call cannot reset the ceiling (Q32/Q37/Q65).
   */
  const sessionCounter: SessionCounter = { state: emptyBudget(), reserved: 0 };
  /** Set when the durable budget record is corrupt; the safe answer is to refuse. */
  let budgetError: string | undefined;
  /** True while the main session runs a turn; a wake-up waits for it to settle (Q108). */
  let busy = false;
  /** After an abort the user asked for quiet: later digests land in context without a turn. */
  let quiet = false;
  /** Open extension dialogs; a wake-up waits for them so no turn starts behind a screen. */
  let uiPrompts = 0;
  let promptOpenedWhileBusy = false;
  let wakeTimer: ReturnType<typeof setTimeout> | undefined;

  const sessionLimits = (): BudgetScope => {
    // No ceiling by default (Q84): a run is bounded by what the caller sets, by the model's
    // context window, and by the caller's abort.
    const maxTokens = numericFlag(pi, MAX_TOKENS_FLAG) ?? UNLIMITED;
    const maxCostUsd = numericFlag(pi, MAX_COST_FLAG);
    return maxCostUsd === undefined ? { maxTokens } : { maxTokens, maxCostUsd };
  };
  setSessionLimits(sessionLimits());

  pi.registerFlag(MAX_TOKENS_FLAG, {
    description: "Per-session token ceiling for agent (default unlimited)",
    type: "string",
  });
  pi.registerFlag(MAX_COST_FLAG, {
    description: "Per-session USD ceiling for agent, enforced only when the provider reports cost",
    type: "string",
  });
  pi.registerFlag(MAX_CONCURRENT_FLAG, {
    description: "Maximum concurrent agent children (default 4, ceiling 8)",
    type: "string",
  });
  pi.registerFlag(SYNC_FLAG, {
    description:
      "Run agent calls synchronously: the main session waits for every child. Off by default; the model cannot request it (Q105)",
    type: "string",
  });

  /** Concurrency limit for `tasks[]`, from the flag, clamped to the step ceiling (Q10=b). */
  const concurrency = (): number => {
    const value = numericFlag(pi, MAX_CONCURRENT_FLAG);
    return value === undefined ? MAX_CONCURRENT : Math.min(value, MAX_STEPS);
  };

  /**
   * Deliver every finished job's digest to the session (Q108). `triggerTurn` starts a run so
   * the model reads the digest without polling; after an abort it is false, so the digest
   * lands in the context without spending a turn the user did not ask for.
   */
  const flushReports = (): void => {
    if (wakeTimer !== undefined) {
      clearTimeout(wakeTimer);
      wakeTimer = undefined;
    }
    const ready = takeUnreported();
    if (ready.length === 0) return;
    const content = ready.map(({ jobId, job }) => jobReportText({ ...job, jobId })).join("\n\n");
    try {
      pi.sendMessage(
        {
          customType: JOB_MESSAGE_TYPE,
          content,
          display: true,
          details: { jobs: ready.map(({ jobId }) => jobId) },
        },
        { triggerTurn: !quiet },
      );
    } catch {
      // This runs from a timer callback, where a throw would take the whole process down.
    }
  };

  /** Debounce so jobs that finish together produce one message, not one turn each. */
  const scheduleReport = (): void => {
    if (wakeTimer !== undefined) return;
    wakeTimer = setTimeout(() => {
      wakeTimer = undefined;
      // While the agent works, the digest waits for agent_settled instead of interrupting it.
      if (!busy && uiPrompts === 0) flushReports();
    }, WAKE_DEBOUNCE_MS);
    wakeTimer.unref?.();
  };

  pi.on("session_start", async (_event, ctx: ExtensionContext) => {
    // The parent spawns a child with the rules env var set (Q43); only the parent delegates.
    childRole = process.env[RULES_ENV] !== undefined;
    agents = discoverAgents(ctx.cwd, getAgentDir()).agents;
    // Discover skills once per session: the catalog names them so the model never has to
    // read a skill file to learn what exists (Q75).
    sessionSkills = discoverSkills(ctx.cwd, getAgentDir()).skills;
    // The widget belongs to the previous session; clear it and its ticker (Q87).
    setUIContext(ctx);
    setSessionLimits(sessionLimits());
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
    // A corrupt record means the spend is unknown; refusing is the only safe answer.
    const restored = restoreBudget(ctx.sessionManager.getBranch() as never);
    if ("error" in restored) {
      budgetError = restored.error;
    } else {
      budgetError = undefined;
      sessionCounter.state = restored.state;
      sessionCounter.reserved = 0;
    }

    // Parent role: recover background jobs from the branch (Q72). A job recorded as
    // `running` was cut off by the restart and is reported as `interrupted`.
    restoreJobs(readJobRecords(ctx.sessionManager.getBranch() as never));
  });

  // Wake-up lifecycle (Q108). A background job outlives the turn that started it, so its
  // digest is pushed into the session when it finishes instead of being polled for.
  pi.on("agent_start", async () => {
    busy = true;
    // A new run is the user asking for activity again, so an earlier abort no longer silences wakes.
    quiet = false;
    // A dialog opened during the previous run cannot outlive it, so a lost ui_prompt_end
    // must not block wakes forever.
    if (uiPrompts > 0 && promptOpenedWhileBusy) {
      uiPrompts = 0;
      promptOpenedWhileBusy = false;
    }
  });

  pi.on("ui_prompt_start", async () => {
    if (uiPrompts === 0) promptOpenedWhileBusy = busy;
    uiPrompts += 1;
  });

  pi.on("ui_prompt_end", async () => {
    uiPrompts = Math.max(0, uiPrompts - 1);
    if (uiPrompts === 0) promptOpenedWhileBusy = false;
    // The digest waited for the screen to close; deliver it now rather than at the next settle.
    if (uiPrompts === 0 && !busy) flushReports();
  });

  pi.on("agent_settled", async (event) => {
    busy = false;
    // After an abort the user asked for quiet: later digests land in the context without a turn.
    quiet = event.aborted;
    // A dialog that is still open owns the screen; its ui_prompt_end delivers the digest.
    if (uiPrompts === 0) flushReports();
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
    // Tell the model which subagents it can launch (Q75). The section lists the agents and
    // every armable skill by name and short description, and states the rule: arm by name,
    // do not read the skill file here — the child reads it. A child process gets no catalog
    // (it does not delegate), so the section costs tokens only in the parent.
    if (!childRole) {
      const catalog = buildCatalog(agents, sessionSkills);
      if (catalog !== "") event.systemPromptOptions.sections["agent_catalog"] = catalog;
    }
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
    description: "List the agents available to the agent tool",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) {
        ctx.ui.notify("agent: /agents needs an interactive UI", "warning");
        return;
      }
      ctx.ui.notify(agentsListing(agents), "info");
    },
  });

  // One display block per child (Q80). A custom entry renders in the transcript but never
  // enters the LLM context, so the four children of a `tasks[]` call stop looking like one
  // message without paying for the digest twice.
  pi.registerEntryRenderer<StepEntry>("agent-step", renderStepEntry);

  /** Turn a finished step into the display block's data. */
  function stepEntry(outcome: BriefOutcome): StepEntry {
    const { preview, previewTruncated } = stepPreview(outcome.text);
    return {
      label: outcome.label,
      status: outcome.status,
      durationMs: outcome.durationMs,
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


  // The human's stop for a background job (Q85). A foreground run is stopped with Esc; a
  // background job outlives that signal, so it needs its own command.
  pi.registerCommand("agent-cancel", {
    description: "Cancel a running background agent job",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) {
        ctx.ui.notify("agent: /agent-cancel needs an interactive UI", "warning");
        return;
      }
      const running = getRunningJobs();
      if (running.length === 0) {
        ctx.ui.notify("agent: no background jobs are running", "info");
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
        deleteActiveJob(jobId);
        clearStepWidget(job.labels);
        appendJob(pi, { jobId, status: "cancelled", at: Date.now() });
      }
      ctx.ui.notify(`agent: cancelled ${targets.length} job(s)`, "info");
    },
  });

  pi.registerTool({
    name: "agent",
    label: "Agent",
    description:
      "Delegate a task to an isolated subagent session and get a bounded digest back. Every run reports exact token, cost and elapsed-time figures; a ceiling is opt-in. " +
      "Background mode is the default: the call returns a jobId immediately and you are woken with the digest when the job finishes — do not poll agent-result. After starting a job, end your turn and wait; do not narrate progress. " +
      "Available agents: scout (read-only codebase exploration), worker (general-purpose default, no domain), reviewer (read-only code review). " +
      "Use /agents to list all available agents.",
    parameters: Type.Object({
      agent: Type.Optional(Type.String({ description: "Agent name. Defaults to worker." })),
      task: Type.Optional(Type.String({ description: "The task for one child." })),
      label: Type.Optional(
        Type.String({ description: "Display label for a single task; defaults to the agent name." }),
      ),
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
              model: Type.Optional(
                Type.String({
                  description:
                    "Model for this step only, as provider/model-id. Overrides the call, the agent and the parent session.",
                }),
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
              model: Type.Optional(
                Type.String({
                  description:
                    "Model for this step only, as provider/model-id. Overrides the call, the agent and the parent session.",
                }),
              ),
            },
            { required: ["task"] },
          ),
          { description: "Sequential steps; each sees the previous step's output." },
        ),
      ),
      skills: Type.Optional(Type.Array(Type.String(), { description: "Skills to arm." })),
      model: Type.Optional(
        Type.String({
          description:
            "Model for every step in this call, as provider/model-id. A step's own `model` wins; absent inherits the agent's model or the parent session's.",
        }),
      ),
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
    }),
    outputSchema: agentToolOutputSchema,
    promptSnippet: "agent: delegate to an isolated subagent with a hard cost ceiling",
    promptGuidelines: [
      "Use agent when a task would flood the context with exploration or produce a large diff.",
      "Every agent call reports tokens, cost and elapsed time.",
      "Do not poll agent-result: a background job wakes you with its digest when it finishes.",
      "Call /agents to see the full list of available agents before choosing one.",
      "After the tool result returns, wait for the user's next message; do not start new work on your own.",
    ],

    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      if (budgetError !== undefined) {
        return {
          content: [{ type: "text", text: `agent: ${budgetError}` }],
          details: {},
          isError: true,
        };
      }
      const planned = planBrief(params);
      if ("error" in planned) {
        return {
          content: [{ type: "text", text: `agent: ${planned.error}` }],
          details: {},
          isError: true,
        };
      }
      const plan = planned.plan;
      const skills = discoverSkills(ctx.cwd, getAgentDir());
      // The widget is drawn into the current session's UI (Q87).
      setUIContext(ctx);
      setSessionLimits(sessionLimits());

      // The model a child inherits: the parent's physical model, never a virtual one (Q95).
      const parentModel = inheritedModel(ctx);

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
        // The model that actually ran: step > call > agent > parent (Q95). Recording the
        // agent's model here would mislabel a step that overrode it.
        const model =
          step?.model ??
          plan.model ??
          agent?.model ??
          (parentModel === undefined ? undefined : `${parentModel.provider}/${parentModel.model}`);
        if (model === undefined) return;
        const { provider, model: modelId } = splitModel(model);
        appendChildUsage(pi, outcome.usage, provider, modelId, outcome.label);
      }

      /** Build dispatch deps with a custom onStep callback (no duplication between modes). */
      function makeDeps(
        onStep: (outcome: BriefOutcome) => void,
        onUsage: (label: string, tokens: number, index: number, total: number) => void,
        abort?: AbortSignal,
      ): DispatchDeps {
        return {
          cwd: ctx.cwd,
          sessionLimits: sessionLimits(),
          sessionCounter,
          maxConcurrent: concurrency(),
          // A background job outlives the tool call that started it, so it is deliberately
          // not tied to that call's signal (Q76).
          ...(abort === undefined ? {} : { signal: abort }),
          resolveAgent: (name) => agents.find((agent) => agent.name === name),
          skillPointers: (agent, callSkills) =>
            planSkills(skills.skills, agent.skills, callSkills, lastUserPrompt).pointers,
          noSkills: (agent, callSkills) =>
            planSkills(skills.skills, agent.skills, callSkills, lastUserPrompt).disabled,
          createClient: (agent, model, noSkills) =>
            createClient(
              agent,
              ctx.cwd,
              {
                ...(parentModel === undefined ? {} : { model: parentModel }),
                ...(ctx.thinkingLevel === undefined ? {} : { thinking: ctx.thinkingLevel }),
              },
              EXTENSION_ENTRY,
              model,
              noSkills,
            ),
          runChild,
          onStep,
          onUsage,
          now: () => Date.now(),
        };
      }

      // Background mode is the default: the main session never waits for sub-agents.
      // Synchronous execution blocks the parent turn, so it is a human decision (Q105):
      // the schema has no `background` field, and only `--agent-sync` turns sync on.
      // `params.background` is still honoured for programmatic callers (tests, codemode),
      // but a `false` is ignored unless the human opted in.
      const syncByDefault = pi.getFlag(SYNC_FLAG) === "true";
      // `background` is deliberately absent from the schema (Q105), so the model cannot
      // send it. A programmatic caller (tests, codemode) may still pass it; read it through
      // a cast because the inferred parameter type no longer carries the field.
      const requested = (params as { background?: boolean }).background;
      // `true` always means background; a `false` or an absent value means background
      // unless the human turned sync on with `--agent-sync`.
      const background = requested === true ? true : !syncByDefault;
      if (background) {
        const jobId = generateJobId();
        const jobSteps: BriefOutcome[] = [];
        if (jobsSize() >= MAX_JOBS) {
          // Never evict a running job: its controller is still live and aborting it
          // would orphan the child. Skip running jobs and, if every job is running,
          // refuse the new job instead of evicting.
          const oldest = allJobs().find(([, job]) => job.status !== "running");
          if (oldest === undefined) {
            return {
              content: [{ type: "text", text: `agent: job queue at capacity (${MAX_JOBS}); refusing new job` }],
              details: {},
              isError: true,
            };
          }
          deleteJob(oldest[0]);
        }
        const controller = new AbortController();
        // The job's clock starts here, so its report can name the duration (Q107).
        const startedAt = Date.now();
        const pendingSteps = plan.mode === "single" ? [plan.steps[0]!] : plan.steps;
        setJob(jobId, {
          status: "running",
          steps: jobSteps,
          controller,
          labels: pendingSteps.map((step) => step.label),
          startedAt,
        });
        appendJob(pi, { jobId, status: "running", at: Date.now() });

        // Mark all pending steps as running before execution starts.
        for (const step of pendingSteps) {
          onStepStart(step.label, step.agent);
        }
        renderStepWidget();
        startStepTicker();
        setActiveJob(jobId, { label: plan.steps[0]?.label, startedAt: Date.now(), status: "running" });

        const bgDeps = makeDeps(
          (outcome) => {
            jobSteps.push(outcome);
            const job = getJob(jobId);
            if (job) job.steps = jobSteps;
            onStepEnd(outcome.label, outcome.tokens, outcome.contextPercent);
            renderStepWidget();
            recordChildUsage(outcome);
            appendStepEntry(pi, stepEntry(outcome));
          },
          (label, tokens, index, total) => {
            // Live tokens for a running step: redraw the widget so the count moves in
            // real time instead of only at the end (Q63).
            setStepTokens(label, tokens);
          },
          controller.signal,
        );

        void (async () => {
          const labels = pendingSteps.map((step) => step.label);
          try {
            const result = await executePlan(plan, bgDeps);
            clearStepWidget(labels);
            if (result.refused !== undefined) {
              const endedAt = Date.now();
              if (!settleJob(jobId, { status: "failed", error: result.refused, steps: jobSteps, startedAt, endedAt, durationMs: endedAt - startedAt })) return;
              deleteActiveJob(jobId);
              appendJob(pi, { jobId, status: "failed", error: result.refused, durationMs: endedAt - startedAt, at: endedAt });
              scheduleReport();
              return;
            }
            const blocks: string[] = [];
            const structured: BriefStructured[] = [];
            for (const outcome of result.outcomes) {
              const formatted = formatResult(outcome);
              blocks.push(formatted.content);
              structured.push(formatted.structuredContent);
            }
            const lastStructured = structured[structured.length - 1]!;
            const lastOutcome = result.outcomes[result.outcomes.length - 1]!;
            const finalStructured: BriefStructured =
              plan.mode === "single" ? lastStructured : { ...lastStructured, steps: structured };
            const details: BriefDetails = { ...finalStructured, text: lastOutcome.text };
            const endedAt = Date.now();
            if (!settleJob(jobId, { status: "completed", result: details, steps: jobSteps, content: blocks.join("\n\n"), startedAt, endedAt, durationMs: endedAt - startedAt })) return;
            deleteActiveJob(jobId);
            appendJob(pi, {
              jobId,
              status: "completed",
              label: lastOutcome.label,
              tokens: lastOutcome.tokens,
              ...(lastOutcome.cost === undefined ? {} : { cost: lastOutcome.cost }),
              durationMs: endedAt - startedAt,
              ...(lastOutcome.sessionFile === undefined ? {} : { sessionFile: lastOutcome.sessionFile }),
              at: endedAt,
            });
            // The digest reaches the session on its own; the model never has to poll (Q108).
            scheduleReport();
          } catch (error) {
            clearStepWidget(labels);
            const endedAt = Date.now();
            if (!settleJob(jobId, { status: "failed", error: String(error), steps: jobSteps, startedAt, endedAt, durationMs: endedAt - startedAt })) return;
            deleteActiveJob(jobId);
            appendJob(pi, { jobId, status: "failed", error: String(error), durationMs: endedAt - startedAt, at: endedAt });
            scheduleReport();
          } finally {
            // Persist the cumulative session spend even when the job failed or was refused.
            appendBudget(pi, sessionCounter.state);
          }
        })();

        return {
          content: [
            {
              type: "text",
              text: `agent: job ${jobId} started (background); you will be woken with the digest when it finishes — do not poll agent-result. End your turn now; do not narrate progress.`,
            },
          ],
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
      const deps = makeDeps(
        (outcome) => {
          completed.push(outcome);
          onStepEnd(outcome.label, outcome.tokens, outcome.contextPercent);
          renderStepWidget();
          recordChildUsage(outcome);
          // The display block is appended for every finished step, whether or not the host
          // gave us `onUpdate`: it is the only per-child view of a `tasks[]` call (Q80).
          appendStepEntry(pi, stepEntry(outcome));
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
        },
        (label, tokens, index, total) => {
          // Live tokens for a running step: redraw the widget so the count moves in
          // real time instead of only at the end (Q63).
          setStepTokens(label, tokens);
          if (onUpdate !== undefined) {
            try {
              onUpdate({
                content: [{ type: "text", text: renderProgressText() }],
                details: {},
              });
            } catch {
              // Progress is observability; a rendering failure must not block execution.
            }
          }
        },
        signal,
      );

      // Live progress ticker: updates the host while steps run.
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

      const stepLabels = pendingSteps.map((step) => step.label);
      let result: ExecutionResult;
      try {
        result = await executePlan(plan, deps);
      } finally {
        if (progressTicker !== undefined) clearInterval(progressTicker);
        clearStepWidget(stepLabels);
        // Persist the cumulative session spend even when the call was refused or threw.
        appendBudget(pi, sessionCounter.state);
      }

      if (result.refused !== undefined) {
        return {
          content: [{ type: "text", text: `agent: ${result.refused}` }],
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
      }
      // Mark any steps still running as done (refusal or early return).
      for (const step of plan.steps) {
        const outcome = result.outcomes.find((o) => o.label === step.label);
        markStepDoneIfRunning(step.label, outcome?.tokens, outcome?.contextPercent);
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

  /** Collect the result of a background agent job (Q69). */
  pi.registerTool({
    name: "agent-result",
    label: "Agent Result",
    description:
      "Return the result of a background agent job started with `agent`. " +
      "You are woken automatically when a job finishes, so call this only to re-read a digest or to cancel a job; do not call it in a loop to wait. " +
      "While the job runs, returns status \"running\"; when finished, returns the full digest. " +
      "Pass `cancel: true` to stop a running job.",
    parameters: Type.Object({
      jobId: Type.Optional(Type.String({ description: "Job id returned by a background agent call." })),
      cancel: Type.Optional(
        Type.Boolean({ description: "Stop a running job instead of collecting it." }),
      ),
    }),
    outputSchema: agentToolOutputSchema,

    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      const jobId = typeof params?.jobId === "string" ? params.jobId : undefined;
      if (jobId === undefined) {
        return {
          content: [{ type: "text", text: "agent-result: a jobId is required" }],
          details: {},
          isError: true,
        };
      }

      const job = getJob(jobId);
      if (job === undefined) {
        return {
          content: [{ type: "text", text: `agent-result: unknown job "${jobId}"` }],
          details: {},
          isError: true,
        };
      }

      // Cancel first: a job with no wall-clock ceiling otherwise runs until the budget stops
      // it, and a background job is not tied to the tool call's signal (Q76, Q77).
      if (params?.cancel === true) {
        if (job.status !== "running") {
          return {
            content: [{ type: "text", text: `agent: job ${jobId} is not running (${job.status})` }],
            details: {},
            isError: true,
            structuredContent: { jobId, status: job.status } as unknown as StructuredContent,
          };
        }
        job.controller?.abort();
        job.status = "cancelled";
        delete job.controller;
        deleteActiveJob(jobId);
        clearStepWidget(job.labels);
        appendJob(pi, { jobId, status: "cancelled", at: Date.now() });
        return {
          content: [
            {
              type: "text",
              text: `agent: job ${jobId} cancelled; ${job.steps.length} step(s) had finished`,
            },
          ],
          details: {},
          structuredContent: { jobId, status: "cancelled" } as unknown as StructuredContent,
        };
      }

      if (job.status === "running") {
        return {
          content: [
            {
              type: "text",
              text: `agent: job ${jobId} is still running; you will be woken when it finishes — do not poll`,
            },
          ],
          details: {},
          structuredContent: { jobId, status: "running" } as unknown as StructuredContent,
        };
      }

      // Interrupted: the parent restarted mid-run, so nothing will ever finish it (Q72).
      if (job.status === "interrupted") {
        deleteJob(jobId);
        const where = job.sessionFile === undefined ? "" : `; session=${job.sessionFile}`;
        return {
          content: [
            {
              type: "text",
              text: `agent: job ${jobId} was interrupted by a restart${where}`,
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
        deleteJob(jobId);
        return {
          content: [
            {
              type: "text",
              text: `agent: job ${jobId} was cancelled; ${job.steps.length} step(s) had finished`,
            },
          ],
          details: {},
          isError: true,
          structuredContent: { jobId, status: "cancelled" } as unknown as StructuredContent,
        };
      }

      // Completed or failed: hand back the result and drop the job from memory.
      deleteJob(jobId);

      if (job.status === "failed") {
        return {
          content: [{ type: "text", text: `agent: job ${jobId} failed: ${job.error ?? "unknown error"}` }],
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
              text: `agent: job ${jobId} completed before the restart; digest not retained${where}`,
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
        content: [{ type: "text", text: job.content ?? result.text ?? "" }],
        details: result,
        structuredContent: result as unknown as StructuredContent,
      };
    },
  });
}

/** Re-exported for the entry stub and for tests that need the flag names. */
export { MAX_COST_FLAG, MAX_TOKENS_FLAG, formatCost, appendChildUsage, type BriefOutcome };
