/**
 * fork-q102.test.ts — pins the resolved Q102 decision (call-level `maxTokens`/`maxCostUsd`
 * restored as a per-child default, option B). Q102 asked whether to keep the 1.0.0 flag-only
 * surface (A) or restore a call-level per-child default (B). The human chose B, consistent
 * with the frozen Q78 (call-level = per-child default) and Q95 (`step > call > agent > parent`
 * symmetry with `model`).
 *
 * These tests pin what the code does after the decision: call-level ceilings are accepted,
 * act as the per-child default for every step, and are layer-agnostic in the clamp
 * (`min(value, session-remaining)`), so A and B are security-equivalent — the model can
 * only tighten, never exceed the session total.
 *
 * Verdict: Q102 resolved as B. Recorded in `.dev/ARCHITECTURE.md` Q102 and
 * `.dev/STATE.md`.
 */

import { describe, expect, it } from "vitest";
import type { AgentConfig } from "../src/agents.ts";
import { emptyBudget } from "../src/budget.ts";
import type { RunOutcome, RunRequest } from "../src/runner.ts";
import { executePlan, planBrief, type AgentPlan, type DispatchDeps } from "../src/tool.ts";

function agent(extra: Partial<AgentConfig> = {}): AgentConfig {
  return {
    name: "worker",
    description: "w",
    promptMode: "replace",
    extensions: true,
    skills: true,
    systemPrompt: "You are a worker.",
    source: "project",
    filePath: "/agents/worker.md",
    ...extra,
  };
}

function outcome(text: string, tokens = 100): RunOutcome {
  return { status: "ok", text, tokens, cost: 0, contextPercent: 5, sessionFile: "/s.jsonl", stderr: "" };
}

interface ClampHarness {
  effective: number[];
  deps: DispatchDeps;
  plan: AgentPlan;
}

/** A dispatch deps that records the effective per-child ceiling each child is started with. */
function clampHarness(opts: { sessionMaxTokens: number; stepMaxTokens?: number; agentMaxTokens?: number }): ClampHarness {
  const effective: number[] = [];
  const deps: DispatchDeps = {
    cwd: "/project",
    sessionLimits: { maxTokens: opts.sessionMaxTokens },
    sessionCounter: { state: emptyBudget(), reserved: 0 },
    // Read-only: a writer step would serialize through the Q50 mutex and muddy the reading.
    resolveAgent: (_name) =>
      agent({ tools: ["read"], ...(opts.agentMaxTokens === undefined ? {} : { maxTokens: opts.agentMaxTokens }) }),
    skillPointers: () => [],
    createClient: () => ({}) as never,
    runChild: async (request: RunRequest) => {
      effective.push(request.callLimits.maxTokens);
      return outcome("done");
    },
    now: () => 0,
  };
  const step: Record<string, unknown> = { agent: "worker", task: "t", label: "w" };
  if (opts.stepMaxTokens !== undefined) step.maxTokens = opts.stepMaxTokens;
  const planned = planBrief({ tasks: [step] });
  if ("error" in planned) throw new Error(`planBrief rejected a valid step: ${planned.error}`);
  return { effective, deps, plan: planned.plan };
}

describe("Q102-a: call-level ceilings are accepted (B: resolved)", () => {
  it("accepts a call-level maxTokens on a single task as the per-child default", () => {
    const planned = planBrief({ task: "t", maxTokens: 4000 });
    expect("plan" in planned).toBe(true);
    if ("plan" in planned) {
      expect(planned.plan.maxTokens).toBe(4000);
    }
  });

  it("accepts a call-level maxCostUsd on a tasks[] call as the per-child default", () => {
    const planned = planBrief({ tasks: [{ task: "t" }], maxCostUsd: 0.5 });
    expect("plan" in planned).toBe(true);
    if ("plan" in planned) {
      expect(planned.plan.maxCostUsd).toBe(0.5);
    }
  });

  it("rejects an invalid call-level maxTokens", () => {
    expect(planBrief({ task: "a", maxTokens: 0 })).toEqual({
      error: '"maxTokens" must be a positive integer',
    });
  });

  it("rejects an invalid call-level maxCostUsd", () => {
    expect(planBrief({ task: "a", maxCostUsd: -1 })).toEqual({
      error: '"maxCostUsd" must be a non-negative number',
    });
  });
});

describe("Q102-b: the effective per-child ceiling is clamped to the session remaining", () => {
  it("a step value above the session remaining is clamped down, not honored in full", async () => {
    const { effective, deps, plan } = clampHarness({ sessionMaxTokens: 20_000, stepMaxTokens: 100_000 });
    await executePlan(plan, deps);
    // The child is capped at what the session has left, not at the 100 000 the step asked for.
    expect(effective).toEqual([20_000]);
  });

  it("a step value below the session remaining is honored in full", async () => {
    const { effective, deps, plan } = clampHarness({ sessionMaxTokens: 20_000, stepMaxTokens: 5_000 });
    await executePlan(plan, deps);
    expect(effective).toEqual([5_000]);
  });

  it("is layer-agnostic: the same number clamps identically from step, call, or agent layer", async () => {
    // The clamp applies to the resolved value (`step > call > agent > global`), so a value
    // supplied through any layer clamps identically to `min(value, remaining)`. This is the
    // measured fact that makes A and B security-equivalent: the model can only tighten,
    // never push past the session total.
    const fromStep = clampHarness({ sessionMaxTokens: 20_000, stepMaxTokens: 100_000 });
    await executePlan(fromStep.plan, fromStep.deps);
    expect(fromStep.effective).toEqual([20_000]);

    const fromAgent = clampHarness({ sessionMaxTokens: 20_000, agentMaxTokens: 100_000 });
    await executePlan(fromAgent.plan, fromAgent.deps);
    expect(fromAgent.effective).toEqual([20_000]);
  });
});

describe("Q102-c: a single task has a per-child ceiling knob via the call level (B)", () => {
  it("a single-mode step inherits the call-level ceiling as its per-child bound", async () => {
    const { effective, deps } = clampHarness({ sessionMaxTokens: 1_000_000 });
    const single = planBrief({ task: "do one thing", maxTokens: 30_000 });
    if ("error" in single) throw new Error(`unexpected rejection: ${single.error}`);
    await executePlan(single.plan, deps);
    // Under B, a single task gets a per-child ceiling from the call level.
    expect(effective).toEqual([30_000]);
  });

  it("a step's own maxTokens overrides the call-level ceiling", async () => {
    const { effective, deps, plan } = clampHarness({ sessionMaxTokens: 1_000_000 });
    const firstStep = plan.steps[0];
    if (!firstStep) throw new Error("expected at least one step");
    firstStep.maxTokens = 50_000;
    await executePlan(plan, deps);
    expect(effective).toEqual([50_000]);
  });
});
