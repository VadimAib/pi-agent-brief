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

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  getAgentDir,
  type ExtensionAPI,
  type ExtensionContext,
  type Skill,
} from "@earendil-works/pi-coding-agent";
import { discoverAgents, loadShippedAgents, type AgentConfig } from "./agents.ts";
import { executeAgentTool } from "./agent-tool.ts";
import { executeAgentResultTool } from "./agent-result-tool.ts";
import {
  MAX_COST_FLAG,
  MAX_TOKENS_FLAG,
  UNLIMITED,
  emptyBudget,
  formatCost,
  type BudgetScope,
} from "./budget.ts";
import { enforceToolCall, type PermissionRule } from "./permissions.ts";
import { readJobRecords, restoreBudget, appendJob } from "./records.ts";
import { agentToolOutputSchema, type BriefOutcome } from "./result.ts";
import { RULES_ENV, readRulesFile } from "./runner.ts";
import { agentResultParameters, agentToolParameters } from "./schema.ts";
import { createMentionCache, discoverSkills } from "./skills.ts";
import { isWriterAgent, MAX_CONCURRENT, MAX_CONCURRENT_FLAG, MAX_STEPS, SYNC_FLAG, ALLOW_KERNEL_FLAG, normalizeToolArgs, type ConfinementLevel, type SessionCounter } from "./tool.ts";
import type { BriefDetails } from "./result.ts";
import { agentsListing, agentListSuffix, buildCatalog, renderCall, renderResult, renderStepEntry, type StepEntry } from "./ui.ts";
import { type BriefJob, getRunningJobs, restoreJobs } from "./jobs.ts";
import { createWake } from "./wake.ts";
import { setUIContext, deleteActiveJob, clearStepWidget, setSessionLimits } from "./live.ts";
import { createConfinementIntegration } from "./confinement.ts";

/** Read a numeric flag, ignoring anything that is not a positive number. */
function numericFlag(pi: ExtensionAPI, name: string): number | undefined {
  const raw = pi.getFlag(name);
  const value = typeof raw === "string" ? Number(raw) : typeof raw === "number" ? raw : undefined;
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** Read `agentAllowKernel` from the host's `settings.json`. Missing file or bad JSON is
 *  not an error: the flag alone still governs. Returns `true` only when the setting is
 *  explicitly `true`. (Option A: persistent pre-approval without the CLI flag.) */
function readSettingsAllowKernel(): boolean {
  try {
    const settingsPath = join(getAgentDir(), "settings.json");
    const content = readFileSync(settingsPath, "utf-8");
    const settings = JSON.parse(content);
    return settings.agentAllowKernel === true;
  } catch {
    return false;
  }
}

/** This package's entry point, resolved from this module, so the child loads the same code. */
const EXTENSION_ENTRY = fileURLToPath(new URL("../index.ts", import.meta.url));

export default function agentExtension(pi: ExtensionAPI): void {
  const mentionCache = createMentionCache();
  let agents: AgentConfig[] = [];
  // The agents shipped with this package are known at load time; user-added agents
  // (project/global) appear at session_start and are listed by /agents and the catalog.
  const shippedAgents = loadShippedAgents();
  const agentDescriptionSuffix = agentListSuffix(shippedAgents);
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
  /**
   * True when the human has approved a `kernel`-level child this session (via the
   * `--agent-allow-kernel` flag, the `agentAllowKernel` setting, or a UI confirmation
   * dialog). Set once and kept for the session so a second `kernel` request does not ask
   * again (Q-confinement).
   */
  let kernelApproved = false;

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
  pi.registerFlag(ALLOW_KERNEL_FLAG, {
    description:
      "Allow children to run at the kernel confinement level (Seatbelt / bubblewrap / Windows restricted token). Off by default; without it a kernel request is refused or asks for confirmation (Q-confinement)",
    type: "string",
  });

  /** Concurrency limit for `tasks[]`, from the flag, clamped to the step ceiling (Q10=b). */
  const concurrency = (): number => {
    const value = numericFlag(pi, MAX_CONCURRENT_FLAG);
    return value === undefined ? MAX_CONCURRENT : Math.min(value, MAX_STEPS);
  };

  /**
   * Deliver every finished job's digest to the session (Q108). The debounce, the busy/dialog
   * gates and the quiet-after-abort rule live in `wake.ts`; this file only forwards the
   * events that change those gates.
   */
  const wake = createWake(pi, {
    busy: () => busy,
    quiet: () => quiet,
    uiPrompts: () => uiPrompts,
  });

  /**
   * Integration with the pi-confinement Pi extension. Detects whether pi-confinement
   * is loaded (its `confinement_status` tool is registered) and subscribes to its
   * confinement-state events on the host's shared event bus. The level is handed to
   * every child run so the sandbox level in digests and wake messages matches what
   * the user sees in the pi-confinement status line. Fail closed: `unavailable`
   * refuses to spawn an unsandboxed child.
   */
  const confinement = createConfinementIntegration(pi);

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
    if (uiPrompts === 0 && !busy) wake.flush();
  });

  pi.on("agent_settled", async (event) => {
    busy = false;
    // After an abort the user asked for quiet: later digests land in the context without a turn.
    quiet = event.aborted;
    // A dialog that is still open owns the screen; its ui_prompt_end delivers the digest.
    if (uiPrompts === 0) wake.flush();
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
  pi.on("tool_call", async (event) =>
    enforceToolCall(sessionRules, rulesError, event, process.cwd()),
  );

  // Release the pi-confinement event-bus subscription on teardown (quit, reload,
  // session replacement). Best-effort: a failed dispose must not block shutdown.
  pi.on("session_shutdown", async () => {
    try {
      confinement.dispose();
    } catch {
      // Teardown must complete regardless.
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
      agentDescriptionSuffix,
    parameters: agentToolParameters,
    // Runs before schema validation, so a model that emits `tasks` as a JSON string is
    // repaired instead of rejected with `tasks.0: expected object, got string`. The cast is
    // deliberate: `normalizeToolArgs` is schema-agnostic and only touches the three array
    // fields, so it cannot violate the schema it is handed.
    prepareArguments: (args) => normalizeToolArgs(args) as never,
    outputSchema: agentToolOutputSchema,
    promptSnippet: "agent: delegate to an isolated subagent with a hard cost ceiling",
    promptGuidelines: [
      "Use agent for a simple, predictable delegation: one call returns one digest.",
      "Use agent when a task would flood the context with exploration or produce a large diff.",
      "Not for mid-run control: steering a child, cancelling it, or iterating until a criterion.",
      "Every agent call reports tokens, cost and elapsed time.",
      "Do not poll agent-result: a background job wakes you with its digest when it finishes.",
      "Call /agents to see the full list of available agents before choosing one.",
      "After the tool result returns, wait for the user's next message; do not start new work on your own.",
    ],

    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      // The --agent-allow-kernel flag pre-approves a kernel-level child for the session.
      // The `agentAllowKernel` setting in settings.json does the same persistently.
      // Without either, the main session with a UI shows a confirmation dialog (Q-confinement).
      const allowKernel = pi.getFlag(ALLOW_KERNEL_FLAG) === "true" || readSettingsAllowKernel();
      const confirmKernel =
        !allowKernel && ctx.hasUI
          ? async (step: { label: string }): Promise<boolean> => {
              // Show a dialog the first time a kernel child is requested; once approved,
              // the result is cached for the session (kernelApproved).
              if (kernelApproved) return true;
              const choice = await ctx.ui.select(
                `Allow kernel confinement for "${step.label}"?`,
                ["Yes, approve kernel for this session", "No, use policy instead"],
              );
              if (choice === "Yes, approve kernel for this session") {
                kernelApproved = true;
                return true;
              }
              return false;
            }
          : undefined;
      return executeAgentTool(
        {
          pi,
          ctx,
          agents,
          sessionCounter,
          sessionLimits: sessionLimits(),
          concurrency: concurrency(),
          lastUserPrompt,
          budgetError,
          scheduleReport: wake.schedule,
          extensionEntry: EXTENSION_ENTRY,
          confinement,
          allowKernel,
          confirmKernel,
        },
        params,
        signal,
        onUpdate,
      );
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
    parameters: agentResultParameters,
    outputSchema: agentToolOutputSchema,

    async execute(_toolCallId, params, _signal, _onUpdate, _ctx) {
      return executeAgentResultTool({ pi }, params);
    },
  });
}

/** Re-exported for the entry stub and for tests that need the flag names. */
export { MAX_COST_FLAG, MAX_TOKENS_FLAG, formatCost, type BriefOutcome };
