/**
 * agent-tool.ts — the `agent` tool's execution body, extracted from `index.ts` (Q104/Q111).
 *
 * `index.ts` keeps the registration and the wiring; this module owns the orchestration:
 * plan validation, the background/foreground split, the job lifecycle and the result
 * envelope. It receives the session state it needs as an `AgentToolRuntime`, so it holds
 * no closure over the extension factory.
 */

import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type {
  AgentToolResult,
  AgentToolUpdateCallback,
  ExtensionAPI,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { AgentConfig } from "./agents.ts";
import type { BudgetScope } from "./budget.ts";
import { allJobs, deleteJob, generateJobId, getJob, jobsSize, MAX_JOBS, setJob, settleJob } from "./jobs.ts";
import {
  clearStepWidget,
  deleteActiveJob,
  markStepDoneIfRunning,
  onStepEnd,
  onStepStart,
  PROGRESS_TICK_MS,
  renderProgressText,
  renderStepWidget,
  setActiveJob,
  setSessionLimits,
  setSessionSpent,
  setStepTokens,
  setUIContext,
  startStepTicker,
} from "./live.ts";
import { appendBudget, appendChildUsage, appendJob, appendStepEntry } from "./records.ts";
import { formatResult, type BriefDetails, type BriefOutcome, type BriefStructured } from "./result.ts";
import { createClient, inheritedModel, runChild, splitModel } from "./runner.ts";
import { discoverSkills, planSkills } from "./skills.ts";
import { executePlan, planBrief, SYNC_FLAG, type AgentStep, type DispatchDeps, type ExecutionResult, type SessionCounter } from "./tool.ts";
import { buildStepEntry } from "./ui.ts";
import { type ConfinementIntegration } from "./confinement.ts";

type StructuredContent = NonNullable<AgentToolResult<BriefDetails>["structuredContent"]>;

/** The session state the tool body needs; `index.ts` supplies it from the factory closure. */
export interface AgentToolRuntime {
  pi: ExtensionAPI;
  ctx: ExtensionContext;
  agents: AgentConfig[];
  sessionCounter: SessionCounter;
  sessionLimits: BudgetScope;
  concurrency: number;
  lastUserPrompt: string;
  budgetError: string | undefined;
  scheduleReport: () => void;
  /** This package's entry, so the child loads the same code. */
  extensionEntry: string;
  /** Integration with the pi-confinement Pi extension (optional; undefined when not loaded). */
  confinement: ConfinementIntegration | undefined;
  /**
   * True when the human has approved a `kernel`-level child this session (via the
   * `--agent-allow-kernel` flag or a UI confirmation). Passed to `DispatchDeps.allowKernel`.
   */
  allowKernel: boolean;
  /**
   * Confirm a `kernel`-level child with the human through the UI. Returns true when
   * approved. Undefined in a headless child (no UI) — the caller then falls back to the
   * flag alone. Passed to `DispatchDeps.confirmKernel`.
   */
  confirmKernel?: (step: AgentStep) => Promise<boolean>;
}

export async function executeAgentTool(
  runtime: AgentToolRuntime,
  params: unknown,
  signal: AbortSignal | undefined,
  onUpdate: AgentToolUpdateCallback | undefined,
): Promise<AgentToolResult<BriefDetails | Record<string, never>>> {
  if (runtime.budgetError !== undefined) {
    return {
      content: [{ type: "text", text: `agent: ${runtime.budgetError}` }],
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
  // Reject unknown agents before any dispatch, naming the available set so the model
  // can recover without another turn (Q20=b).
  const unknownAgents = [...new Set(plan.steps.map((step) => step.agent))].filter(
    (name) => !runtime.agents.some((agent) => agent.name === name),
  );
  if (unknownAgents.length > 0) {
    const available = runtime.agents.map((agent) => `"${agent.name}"`).join(", ");
    return {
      content: [{ type: "text", text: `agent: unknown agent ${unknownAgents.map((name) => `"${name}"`).join(", ")}; available agents: ${available}` }],
      details: {},
      isError: true,
    };
  }
  const skills = discoverSkills(runtime.ctx.cwd, getAgentDir());
  // The widget is drawn into the current session's UI (Q87).
  setUIContext(runtime.ctx);
  setSessionLimits(runtime.sessionLimits);

  // The model a child inherits: the parent's physical model, never a virtual one (Q95).
  const parentModel = inheritedModel(runtime.ctx);

  /**
   * Add the child's spend to the parent's totals (Q85). `appendUsage` is the host's
   * channel for usage the session's own messages do not carry, so the footer and
   * `/session` count the children too. The model is the child's own when the agent
   * sets one, otherwise the parent's.
   */
  function recordChildUsage(outcome: BriefOutcome): void {
    if (outcome.usage === undefined) return;
    const step = plan.steps.find((entry) => entry.label === outcome.label);
    const agent = step === undefined ? undefined : runtime.agents.find((entry) => entry.name === step.agent);
    // The model that actually ran: step > call > agent > parent (Q95). Recording the
    // agent's model here would mislabel a step that overrode it.
    const model =
      step?.model ??
      plan.model ??
      agent?.model ??
      (parentModel === undefined ? undefined : `${parentModel.provider}/${parentModel.model}`);
    if (model === undefined) return;
    const { provider, model: modelId } = splitModel(model);
    appendChildUsage(runtime.pi, outcome.usage, provider, modelId, outcome.label);
  }

  /** Build dispatch deps with a custom onStep callback (no duplication between modes). */
  function makeDeps(
    onStep: (outcome: BriefOutcome) => void,
    onUsage: (label: string, tokens: number, index: number, total: number) => void,
    abort?: AbortSignal,
  ): DispatchDeps {
    return {
      cwd: runtime.ctx.cwd,
      sessionLimits: runtime.sessionLimits,
      sessionCounter: runtime.sessionCounter,
      maxConcurrent: runtime.concurrency,
      // A background job outlives the tool call that started it, so it is deliberately
      // not tied to that call's signal (Q76).
      ...(abort === undefined ? {} : { signal: abort }),
      resolveAgent: (name) => runtime.agents.find((agent) => agent.name === name),
      skillPointers: (agent, callSkills) =>
        planSkills(skills.skills, agent.skills, callSkills, runtime.lastUserPrompt).pointers,
      noSkills: (agent, callSkills) =>
        planSkills(skills.skills, agent.skills, callSkills, runtime.lastUserPrompt).disabled,
      createClient: (agent, model, noSkills, confinement) =>
        createClient(
          agent,
          runtime.ctx.cwd,
          {
            ...(parentModel === undefined ? {} : { model: parentModel }),
            ...(runtime.ctx.thinkingLevel === undefined ? {} : { thinking: runtime.ctx.thinkingLevel }),
          },
          runtime.extensionEntry,
          model,
          noSkills,
          // The step's resolved confinement wins over the pi-confinement extension level;
          // when both are undefined, wrapWithSandboxArgv degrades to passthrough.
          confinement ?? runtime.confinement?.level,
        ),
      runChild,
      onStep,
      onUsage,
      // The pi-confinement extension level is the default layer (Q-confinement): the last
      // in the precedence chain `step > call > agent > pi-confinement extension`.
      // `"unavailable"` (probeError) fails closed in wrapWithSandboxArgv.
      ...(runtime.confinement?.level === undefined
        ? {}
        : { confinementLevel: runtime.confinement.level }),
      // `kernel` approval: the --agent-allow-kernel flag pre-approves for the session;
      // otherwise the main session with a UI shows a confirmation dialog.
      allowKernel: runtime.allowKernel,
      ...(runtime.confirmKernel === undefined
        ? {}
        : { confirmKernel: runtime.confirmKernel }),
      now: () => Date.now(),
    };
  }

  // Background mode is the default: the main session never waits for sub-runtime.agents.
  // Synchronous execution blocks the parent turn, so it is a human decision (Q105):
  // the schema has no `background` field, and only `--agent-sync` turns sync on.
  // `params.background` is still honoured for programmatic callers (tests, codemode),
  // but a `false` is ignored unless the human opted in.
  const syncByDefault = runtime.pi.getFlag(SYNC_FLAG) === "true";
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
    appendJob(runtime.pi, { jobId, status: "running", at: Date.now() });

    // Mark all pending steps as running before execution starts.
    setSessionSpent(runtime.sessionCounter.state.tokens);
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
        // The fold already happened inside `executePlan`; seed the footer from it.
        setSessionSpent(runtime.sessionCounter.state.tokens);
        renderStepWidget();
        recordChildUsage(outcome);
        appendStepEntry(runtime.pi, buildStepEntry(outcome));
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
          appendJob(runtime.pi, { jobId, status: "failed", error: result.refused, durationMs: endedAt - startedAt, at: endedAt });
          runtime.scheduleReport();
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
        if (
          !settleJob(jobId, {
            status: "completed",
            result: details,
            steps: jobSteps,
            content: blocks.join("\n\n"),
            confinementLevel: lastOutcome.confinementLevel,
            startedAt,
            endedAt,
            durationMs: endedAt - startedAt,
          })
        ) return;
        deleteActiveJob(jobId);
        appendJob(runtime.pi, {
          jobId,
          status: "completed",
          label: lastOutcome.label,
          tokens: lastOutcome.tokens,
          ...(lastOutcome.cost === undefined ? {} : { cost: lastOutcome.cost }),
          durationMs: endedAt - startedAt,
          ...(lastOutcome.sessionFile === undefined ? {} : { sessionFile: lastOutcome.sessionFile }),
          ...(lastOutcome.confinementLevel === undefined ? {} : { confinementLevel: lastOutcome.confinementLevel }),
          at: endedAt,
        });
        // The digest reaches the session on its own; the model never has to poll (Q108).
        runtime.scheduleReport();
      } catch (error) {
        clearStepWidget(labels);
        const endedAt = Date.now();
        if (!settleJob(jobId, { status: "failed", error: String(error), steps: jobSteps, startedAt, endedAt, durationMs: endedAt - startedAt })) return;
        deleteActiveJob(jobId);
        appendJob(runtime.pi, { jobId, status: "failed", error: String(error), durationMs: endedAt - startedAt, at: endedAt });
        runtime.scheduleReport();
      } finally {
        // Persist the cumulative session spend even when the job failed or was refused.
        appendBudget(runtime.pi, runtime.sessionCounter.state);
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
  setSessionSpent(runtime.sessionCounter.state.tokens);
  for (const step of pendingSteps) {
    onStepStart(step.label, step.agent);
  }
  renderStepWidget();
  startStepTicker();
  const deps = makeDeps(
    (outcome) => {
      completed.push(outcome);
      onStepEnd(outcome.label, outcome.tokens, outcome.contextPercent);
      // The fold already happened inside `executePlan`; seed the footer from it.
      setSessionSpent(runtime.sessionCounter.state.tokens);
      renderStepWidget();
      recordChildUsage(outcome);
      // The display block is appended for every finished step, whether or not the host
      // gave us `onUpdate`: it is the only per-child view of a `tasks[]` call (Q80).
      appendStepEntry(runtime.pi, buildStepEntry(outcome));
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
    appendBudget(runtime.pi, runtime.sessionCounter.state);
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
}
