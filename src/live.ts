/**
 * live.ts — live step widget for the `agent` tool.
 *
 * Tracks active steps and background jobs, renders the launch widget (one row per
 * child, running first, then done), and builds a one-line progress summary. Pure
 * rendering: takes values that are already final and turns them into text/rows.
 *
 * The widget is drawn into the host UI via `ctx.ui.setWidget` and costs no context
 * tokens (custom entries never enter the LLM context — Q80).
 *
 * Extracted from `src/index.ts` per Q104 to reduce change amplification.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { BudgetScope } from "./budget.ts";
import { formatDuration, type BriefOutcome } from "./result.ts";

/** One child's live state, populated by `onStepStart`/`onStepEnd`. */
export interface ActiveStep {
  label: string;
  agent: string;
  status: "running" | "done";
  startedAt: number;
  /** Set when the step finishes; elapsed time is shown only after completion. */
  finishedAt?: number;
  /** Tokens spent so far (0 while running, final value once done). */
  tokens?: number;
  /** Context fill in percent, from the child's `getSessionStats()` once done. */
  contextPercent?: number;
}

export interface ActiveJobInfo {
  label?: string;
  startedAt: number;
  status: "running";
}

const activeSteps = new Map<string, ActiveStep>();
const activeJobs = new Map<string, ActiveJobInfo>();
let sessionStartedAt: number | undefined;

/** The host UI context; refreshed on `session_start` and `execute`. */
let uiContext: ExtensionContext | undefined;
let stepTicker: ReturnType<typeof setInterval> | undefined;
let currentSessionLimits: BudgetScope = { maxTokens: Infinity };

export function setSessionLimits(limits: BudgetScope): void {
  currentSessionLimits = limits;
}

/** The widget key: one row per running or finished child (Q87). */
export const STEP_WIDGET_KEY = "agent-steps";

/** How often the live progress ticker fires while steps run (ms). */
export const PROGRESS_TICK_MS = 2000;

export function setUIContext(ctx: ExtensionContext | undefined): void {
  uiContext = ctx;
}

export function onStepStart(label: string, agent: string): void {
  if (sessionStartedAt === undefined) sessionStartedAt = Date.now();
  activeSteps.set(label, { label, agent, status: "running", startedAt: Date.now(), tokens: 0 });
}

export function onStepEnd(
  label: string,
  tokens?: number,
  contextPercent?: number,
): void {
  const step = activeSteps.get(label);
  if (step === undefined) return;
  activeSteps.set(label, {
    ...step,
    status: "done",
    finishedAt: Date.now(),
    tokens,
    ...(contextPercent === undefined ? {} : { contextPercent }),
  });
}

/** Update the live token count for a still-running step (Q63). */
export function setStepTokens(label: string, tokens: number): void {
  const step = activeSteps.get(label);
  if (step === undefined || step.status !== "running") return;
  step.tokens = tokens;
  renderStepWidget();
}

export function setActiveJob(
  jobId: string,
  info: { label?: string; startedAt: number; status: "running" },
): void {
  activeJobs.set(jobId, info);
}

export function deleteActiveJob(jobId: string): void {
  activeJobs.delete(jobId);
}

export function markStepDoneIfRunning(label: string, tokens?: number, contextPercent?: number): void {
  const step = activeSteps.get(label);
  if (step?.status === "running") {
    onStepEnd(label, tokens, contextPercent);
  }
}

/** Stop the widget ticker; safe to call when it is not running. */
export function stopStepTicker(): void {
  if (stepTicker !== undefined) {
    clearInterval(stepTicker);
    stepTicker = undefined;
  }
}

/**
 * Sum of tokens from finished steps in the current call, for the live widget and
 * progress text. Each child tracks its own counter; this is only the display aggregate.
 */
export function sessionSpent(): number {
  let total = 0;
  for (const step of activeSteps.values()) {
    if (typeof step.tokens === "number") total += step.tokens;
  }
  return total;
}

/** Wall clock when the first step of the current call started; undefined until then. */
export function sessionStarted(): number | undefined {
  return sessionStartedAt;
}

/** Clear steps (and the session timer when clearing all). Redraws the widget. */
export function clearStepWidget(labels?: readonly string[]): void {
  if (labels === undefined) {
    activeSteps.clear();
    sessionStartedAt = undefined;
  } else {
    for (const label of labels) activeSteps.delete(label);
  }
  if (![...activeSteps.values()].some((step) => step.status === "running")) stopStepTicker();
  renderStepWidget();
}

export function startStepTicker(): void {
  if (stepTicker !== undefined) return;
  stepTicker = setInterval(() => {
    renderStepWidget();
    if (![...activeSteps.values()].some((step) => step.status === "running")) stopStepTicker();
  }, PROGRESS_TICK_MS);
  stepTicker.unref?.();
}

/**
 * Draw the live step list: one row per child, running first. Running rows show the
 * label, agent, elapsed time and tokens spent so far. Done rows show the final elapsed
 * time and tokens together: `✓ label · Ns · M tokens`. Elapsed time is shown from the
 * start, not only at completion (Q107): a run that has been going for two minutes must
 * look different from one that started a second ago.
 *
 * Session limits are read from module state set by `setSessionLimits` (called from
 * `src/index.ts`), so this module has no dependency on the host `pi` API.
 */
export function renderStepWidget(): void {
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
  const spent = sessionSpent();
  const session =
    currentSessionLimits.maxTokens === Infinity
      ? `session ${spent} tokens`
      : `session ${spent}/${currentSessionLimits.maxTokens} tokens`;
  const started = sessionStartedAt;
  const sessionTime =
    started === undefined ? "" : ` · ${formatDuration(Date.now() - started)}`;
  const rows = [`agent · ${session}${sessionTime}`];
  for (const step of steps.filter((entry) => entry.status === "running")) {
    const tokens = step.tokens === undefined ? "" : ` · ${step.tokens} tokens`;
    const seconds = ` · ${formatDuration(Date.now() - step.startedAt)}`;
    rows.push(`▸ ${step.label} (${step.agent})${seconds}${tokens}`);
  }
  for (const step of steps.filter((entry) => entry.status === "done")) {
    const tokens = step.tokens === undefined ? "" : ` · ${step.tokens} tokens`;
    const seconds =
      step.finishedAt === undefined ? "" : ` · ${formatDuration(step.finishedAt - step.startedAt)}`;
    rows.push(`✓ ${step.label}${seconds}${tokens}`);
  }
  try {
    ctx.ui.setWidget(STEP_WIDGET_KEY, rows);
  } catch {
    // A redraw must never throw into a tool call.
  }
}

/** Start the widget ticker while at least one step runs; it stops itself when none do. */
export function startStepTickerIfNeeded(): void {
  if (stepTicker !== undefined) return;
  if (![...activeSteps.values()].some((step) => step.status === "running")) return;
  startStepTicker();
}

/**
 * Render a one-line progress summary from the current active steps/jobs.
 * Session limits are read from module state set by `setSessionLimits`.
 */
export function renderProgressText(): string {
  const spent = sessionSpent();
  const left =
    currentSessionLimits.maxTokens === Infinity
      ? "no ceiling"
      : `${Math.max(0, currentSessionLimits.maxTokens - spent)} left`;
  const running = [...activeSteps.values()].filter((s) => s.status === "running");
  const parts: string[] = [];
  if (running.length > 0) {
    parts.push(`${running.length} agent(s) running`);
    for (const step of running) {
      const forMs = formatDuration(Date.now() - step.startedAt);
      parts.push(`${step.label} (${step.agent}): ${forMs}`);
    }
  } else {
    parts.push("no agents running");
  }
  parts.push(
    spent > 0
      ? `session ${spent}${currentSessionLimits.maxTokens === Infinity ? "" : `/${currentSessionLimits.maxTokens}`} tokens (${left})`
      : "session starting",
  );
  if (activeJobs.size > 0) parts.push(`${activeJobs.size} background job(s)`);
  return `agent progress — ${parts.join("; ")}`;
}
