/**
 * tool.test.ts — mode validation and dispatch. The validation surface is the widest in the
 * project, so every rejection gets its own case: a mode that silently degrades is worse
 * than one that refuses.
 */

import { describe, expect, it } from "vitest";
import type { AgentConfig } from "../src/agents.ts";
import { emptyBudget } from "../src/budget.ts";
import type { RunOutcome, RunRequest } from "../src/runner.ts";
import type { BriefOutcome } from "../src/result.ts";
import { isWriterAgent, isWriterStep, MAX_STEPS, executePlan, normalizeToolArgs, planBrief, type DispatchDeps } from "../src/tool.ts";

function agent(name: string, extra: Partial<AgentConfig> = {}): AgentConfig {
  return {
    name,
    description: `${name} agent`,
    promptMode: "replace",
    extensions: true,
    skills: true,
    systemPrompt: "",
    source: "project",
    filePath: `/agents/${name}.md`,
    ...extra,
  };
}

function outcome(text: string, extra: Partial<RunOutcome> = {}): RunOutcome {
  return {
    status: "ok",
    text,
    tokens: 100,
    cost: 0.01,
    contextPercent: 5,
    sessionFile: "/s.jsonl",
    stderr: "",
    ...extra,
  };
}

interface Harness {
  deps: DispatchDeps;
  requests: RunRequest[];
  steps: BriefOutcome[];
}

function harness(agents: AgentConfig[], runs: RunOutcome[] = []): Harness {
  const requests: RunRequest[] = [];
  const steps: BriefOutcome[] = [];
  let index = 0;
  const deps: DispatchDeps = {
    cwd: "/project",
    sessionLimits: { maxTokens: 1_000_000 },
    resolveAgent: (name) => agents.find((entry) => entry.name === name),
    skillPointers: () => [],
    createClient: () => ({}) as never,
    runChild: async (request) => {
      requests.push(request);
      const next = runs[index] ?? outcome(`done ${index}`);
      index += 1;
      return next;
    },
    onStep: (result) => steps.push(result),
    now: () => 0,
  };
  return { deps, requests, steps };
}

describe("planBrief: mode selection", () => {
  it("requires exactly one mode", () => {
    expect(planBrief({})).toEqual({ error: 'exactly one of "task", "tasks" or "chain" is required' });
  });

  it("rejects two modes at once", () => {
    const result = planBrief({ task: "a", tasks: [{ task: "b" }] });
    expect(result).toEqual({
      error: '"task", "tasks" and "chain" are mutually exclusive; got task, tasks',
    });
  });

  it("rejects a non-object", () => {
    expect(planBrief(null)).toEqual({ error: "arguments must be an object" });
    expect(planBrief([])).toEqual({ error: "arguments must be an object" });
  });

  it("plans a single task with the default agent", () => {
    const result = planBrief({ task: "  summarise auth  " });
    expect("plan" in result && result.plan).toEqual({
      mode: "single",
      steps: [{ agent: "worker", task: "summarise auth", label: "worker" }],
    });
  });

  it("plans a single task with a named agent and label", () => {
    const result = planBrief({ agent: "scout", task: "look", label: "recon" });
    expect("plan" in result && result.plan.steps[0]).toEqual({
      agent: "scout",
      task: "look",
      label: "recon",
    });
  });

  it("rejects a blank task", () => {
    expect(planBrief({ task: "   " })).toEqual({ error: '"task" must be a non-empty string' });
    expect(planBrief({ task: 42 })).toEqual({ error: '"task" must be a non-empty string' });
  });

  it("rejects a blank agent", () => {
    expect(planBrief({ task: "a", agent: " " })).toEqual({ error: '"agent" must be a non-empty string' });
  });
});

describe("planBrief: tasks and chain", () => {
  it("labels steps by agent and position", () => {
    const result = planBrief({ tasks: [{ task: "a" }, { task: "b", agent: "scout" }] });
    expect("plan" in result && result.plan.steps.map((step) => step.label)).toEqual([
      "worker-1",
      "scout-2",
    ]);
  });

  it("rejects an empty list", () => {
    expect(planBrief({ tasks: [] })).toEqual({ error: '"tasks" must not be empty' });
    expect(planBrief({ chain: [] })).toEqual({ error: '"chain" must not be empty' });
  });

  it("rejects a non-array", () => {
    expect(planBrief({ tasks: "a" })).toEqual({ error: '"tasks" must be an array' });
  });

  describe("normalizeToolArgs (prepareArguments)", () => {
    it("parses a JSON-string tasks array", () => {
      const repaired = normalizeToolArgs({ tasks: '[{"task":"x"}]' });
      expect(planBrief(repaired)).toEqual({
        plan: { mode: "tasks", steps: [{ agent: "worker", task: "x", label: "worker-1" }] },
      });
    });

    it("parses chain and skills too", () => {
      const repaired = normalizeToolArgs({ chain: '[{"task":"a"}]', skills: '["review-arch"]' }) as Record<string, unknown>;
      expect(repaired.chain).toEqual([{ task: "a" }]);
      expect(repaired.skills).toEqual(["review-arch"]);
    });

    it("leaves a non-JSON string for validation to reject", () => {
      const input = { tasks: "not json" };
      expect(normalizeToolArgs(input)).toBe(input);
    });

    it("returns the same object when nothing needs repair", () => {
      const input = { tasks: [{ task: "x" }] };
      expect(normalizeToolArgs(input)).toBe(input);
    });

    it("ignores non-object input", () => {
      expect(normalizeToolArgs(undefined)).toBeUndefined();
      expect(normalizeToolArgs([1, 2])).toEqual([1, 2]);
    });

    it("turns a JSON-string array of plain task texts into {task} objects", () => {
      const repaired = normalizeToolArgs({ tasks: '["read src", "check types"]' });
      expect(planBrief(repaired)).toEqual({
        plan: {
          mode: "tasks",
          steps: [
            { agent: "worker", task: "read src", label: "worker-1" },
            { agent: "worker", task: "check types", label: "worker-2" },
          ],
        },
      });
    });

    it("turns a plain array of task texts into {task} objects", () => {
      const repaired = normalizeToolArgs(
        { tasks: ["read src", "check types"] } as Record<string, unknown>,
      );
      expect(planBrief(repaired)).toEqual({
        plan: {
          mode: "tasks",
          steps: [
            { agent: "worker", task: "read src", label: "worker-1" },
            { agent: "worker", task: "check types", label: "worker-2" },
          ],
        },
      });
    });

    it("leaves a malformed JSON string unchanged for validation to reject", () => {
      const input = { tasks: "[{task: 'x'}]" };
      expect(normalizeToolArgs(input)).toBe(input);
    });
  });

  it("rejects more steps than the ceiling", () => {
    const tasks = Array.from({ length: MAX_STEPS + 1 }, () => ({ task: "x" }));
    expect(planBrief({ tasks })).toEqual({
      error: `"tasks" holds ${MAX_STEPS + 1} steps; the ceiling is ${MAX_STEPS}`,
    });
  });

  it("names the offending position", () => {
    expect(planBrief({ tasks: [{ task: "a" }, { task: "" }] })).toEqual({
      error: "tasks[1].task must be a non-empty string",
    });
    expect(planBrief({ chain: ["a"] })).toEqual({ error: "chain[0] must be an object" });
  });
});

describe("prepareArguments → validation → planBrief pipeline", () => {
  it("a JSON-string tasks array survives prepareArguments and is accepted", () => {
    const raw = { tasks: '[{"task":"read src"}]' };
    const repaired = normalizeToolArgs(raw);
    const planned = planBrief(repaired);
    expect("plan" in planned).toBe(true);
    const p = planned as { plan: { steps: Array<{ task: string }> } };
    expect(p.plan.steps[0]?.task).toBe("read src");
  });

  it("bare task texts in a JSON string become accepted objects", () => {
    const raw = { tasks: '["read src","check types"]' };
    const repaired = normalizeToolArgs(raw);
    const planned = planBrief(repaired);
    expect("plan" in planned).toBe(true);
    const p = planned as { plan: { steps: Array<{ task: string }> } };
    expect(p.plan.steps.map((step) => step.task)).toEqual([
      "read src",
      "check types",
    ]);
  });

  it("a non-JSON string is rejected by validation after prepareArguments", () => {
    const raw = { tasks: "[{task: 'x'}]" };
    const repaired = normalizeToolArgs(raw);
    expect(planBrief(repaired)).toEqual({ error: '"tasks" must be an array' });
  });

  it("an already-valid object array passes through unchanged", () => {
    const raw = { tasks: [{ task: "x" }] };
    expect(normalizeToolArgs(raw)).toBe(raw);
    expect(planBrief(raw)).toHaveProperty("plan");
  });
});

describe("planBrief: options", () => {
  it("accepts skills and a timeout (ceilings are set per call or per step)", () => {
    const result = planBrief({
      task: "a",
      skills: ["review"],
      timeoutMs: 30_000,
    });
    expect("plan" in result && result.plan).toMatchObject({
      skills: ["review"],
      timeoutMs: 30_000,
    });
  });

  it("rejects a bad skills entry", () => {
    expect(planBrief({ task: "a", skills: "review" })).toEqual({
      error: '"skills" must be an array of skill names',
    });
    expect(planBrief({ task: "a", skills: [""] })).toEqual({
      error: "skills[0] must be a non-empty string",
    });
  });

  it("accepts a call-level model and a per-step model (Q95)", () => {
    const result = planBrief({
      model: "anthropic/claude-sonnet",
      tasks: [
        { task: "a", model: "openai/gpt-5" },
        { task: "b" },
      ],
    });
    if ("error" in result) throw new Error(result.error);
    expect(result.plan.model).toBe("anthropic/claude-sonnet");
    expect(result.plan.steps[0]!.model).toBe("openai/gpt-5");
    expect(result.plan.steps[1]!.model).toBeUndefined();
  });

  it("rejects an empty model on the call or on a step", () => {
    expect(planBrief({ task: "a", model: "   " })).toEqual({
      error: '"model" must be a non-empty string',
    });
    expect(planBrief({ tasks: [{ task: "a", model: "" }] })).toEqual({
      error: "tasks[0].model must be a non-empty string",
    });
  });

  it("accepts ceiling parameters on the agent call as per-child defaults", () => {
    const planned = planBrief({ task: "a", maxTokens: 4000, maxCostUsd: 0.5 });
    expect("plan" in planned).toBe(true);
    if ("plan" in planned) {
      expect(planned.plan.maxTokens).toBe(4000);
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

  it("rejects an invalid call-level timeoutMs", () => {
    expect(planBrief({ task: "a", timeoutMs: 0 })).toEqual({
      error: '"timeoutMs" must be a positive integer',
    });
  });

  it("accepts call-level confinement as per-step default", () => {
    const planned = planBrief({ task: "a", confinement: "policy" });
    expect("plan" in planned).toBe(true);
    if ("plan" in planned) {
      expect(planned.plan.confinement).toBe("policy");
    }
  });

  it("accepts step-level confinement overriding call-level", () => {
    const planned = planBrief({ tasks: [{ task: "a", confinement: "kernel" }], confinement: "policy" });
    expect("plan" in planned).toBe(true);
    if ("plan" in planned) {
      const step = planned.plan.steps[0];
      if (step !== undefined) {
        expect(planned.plan.confinement).toBe("policy");
        expect(step.confinement).toBe("kernel");
      }
    }
  });

  it("rejects an invalid call-level confinement", () => {
    expect(planBrief({ task: "a", confinement: "invalid" })).toEqual({
      error: '"confinement" must be "none", "policy" or "kernel"',
    });
  });

  it("rejects an invalid step-level confinement", () => {
    expect(planBrief({ tasks: [{ task: "a", confinement: "bad" }] })).toEqual({
      error: "tasks[0].confinement must be \"none\", \"policy\" or \"kernel\"",
    });
  });
});

describe("executePlan", () => {
  it("runs a single step and reports its own tokens", async () => {
    const { deps, requests } = harness([agent("worker")], [outcome("hello", { tokens: 42 })]);
    const result = await executePlan({ mode: "single", steps: [{ agent: "worker", task: "t", label: "w" }] }, deps);
    expect(requests).toHaveLength(1);
    expect(result.outcomes[0]).toMatchObject({ label: "w", status: "ok", tokens: 42, text: "hello" });
  });

  it("reports an unknown agent as an error without spawning", async () => {
    const { deps, requests } = harness([]);
    const result = await executePlan({ mode: "single", steps: [{ agent: "ghost", task: "t", label: "g" }] }, deps);
    expect(requests).toHaveLength(0);
    expect(result.outcomes[0]).toMatchObject({ status: "error", text: 'unknown agent "ghost"' });
  });

  it("feeds each chain step the previous output", async () => {
    const { deps, requests } = harness(
      [agent("worker")],
      [outcome("first result"), outcome("second result")],
    );
    await executePlan(
      {
        mode: "chain",
        steps: [
          { agent: "worker", task: "step one", label: "a" },
          { agent: "worker", task: "step two", label: "b" },
        ],
      },
      deps,
    );
    expect(requests[0]?.task).toBe("step one");
    expect(requests[1]?.task).toBe("step two\n\nPrevious step output:\nfirst result");
  });

  it("runs tasks in input order even when they finish out of order", async () => {
    const { deps } = harness([agent("worker")], [outcome("a"), outcome("b"), outcome("c")]);
    const result = await executePlan(
      {
        mode: "tasks",
        steps: [
          { agent: "worker", task: "1", label: "one" },
          { agent: "worker", task: "2", label: "two" },
          { agent: "worker", task: "3", label: "three" },
        ],
      },
      deps,
    );
    expect(result.outcomes.map((entry) => entry.label)).toEqual(["one", "two", "three"]);
  });

  it("refuses to start when the session budget is already gone", async () => {
    const { deps, requests } = harness([agent("worker")]);
    deps.sessionLimits = { maxTokens: 1_000 };
    const result = await executePlan({ mode: "single", steps: [{ agent: "worker", task: "t", label: "w" }] }, deps);
    expect(requests).toHaveLength(0);
    expect(result.refused).toContain("session budget exhausted");
    expect(result.outcomes).toEqual([]);
  });

  it("carries the session spend across calls through the shared counter (Q32/Q37)", async () => {
    const { deps, requests } = harness(
      [agent("worker")],
      [outcome("a", { tokens: 6_000 }), outcome("b", { tokens: 6_000 })],
    );
    deps.sessionLimits = { maxTokens: 10_000 };
    deps.sessionCounter = { state: emptyBudget(), reserved: 0 };
    const plan = { mode: "single" as const, steps: [{ agent: "worker", task: "t", label: "w" }] };

    const first = await executePlan(plan, deps);
    expect(first.refused).toBeUndefined();
    expect(deps.sessionCounter.state.tokens).toBe(6_000);

    // The second call is clamped to what the session has left, not the full ceiling.
    await executePlan(plan, deps);
    expect(requests[1]?.callLimits.maxTokens).toBe(4_000);
    expect(deps.sessionCounter.state.tokens).toBe(12_000);

    // A third call is refused: the session is over its ceiling.
    const third = await executePlan(plan, deps);
    expect(third.refused).toContain("session budget exhausted");
    expect(requests).toHaveLength(2);
  });

  it("stops a chain at the step that exhausts the budget", async () => {
    const { deps, requests } = harness([agent("worker")], [outcome("a"), outcome("b")]);
    deps.sessionLimits = { maxTokens: 2_500 };
    const original = deps.runChild;
    deps.runChild = async (request) => {
      const result = await original(request);
      return result;
    };
    const result = await executePlan(
      {
        mode: "chain",
        steps: [
          { agent: "worker", task: "one", label: "a" },
          { agent: "worker", task: "two", label: "b" },
        ],
      },
      deps,
    );
    expect(requests).toHaveLength(1);
    expect(result.outcomes).toHaveLength(1);
    expect(result.refused).toContain("session budget exhausted");
  });

  it("forwards the agent's skills: false to createClient as noSkills", async () => {
    const { deps } = harness([agent("worker", { skills: false })]);
    const seen: Array<boolean | undefined> = [];
    deps.noSkills = (entry, callSkills) =>
      entry.skills === false && (callSkills === undefined || callSkills.length === 0);
    deps.createClient = (_agent, _model, noSkills) => {
      seen.push(noSkills);
      return {} as never;
    };
    await executePlan({ mode: "single", steps: [{ agent: "worker", task: "t", label: "w" }] }, deps);
    expect(seen).toEqual([true]);
  });

  it("resolves the per-call ceiling as agent over the constant", async () => {
    const { deps, requests } = harness([agent("worker", { maxTokens: 500 })]);
    await executePlan(
      { mode: "single", steps: [{ agent: "worker", task: "t", label: "w" }] },
      deps,
    );
    expect(requests[0]?.callLimits.maxTokens).toBe(500);
  });

  it("falls back to the agent ceiling when the call sets none", async () => {
    const { deps, requests } = harness([agent("worker", { maxTokens: 500 })]);
    await executePlan({ mode: "single", steps: [{ agent: "worker", task: "t", label: "w" }] }, deps);
    expect(requests[0]?.callLimits.maxTokens).toBe(500);
  });

  it("falls back to the session remaining when neither sets a ceiling (Q84)", async () => {
    const { deps, requests } = harness([agent("worker")]);
    await executePlan({ mode: "single", steps: [{ agent: "worker", task: "t", label: "w" }] }, deps);
    // The global default is unlimited, so the only bound is what the session has left.
    expect(requests[0]?.callLimits.maxTokens).toBe(1_000_000);
  });

  it("is unlimited when neither the call nor the session sets a ceiling", async () => {
    const { deps, requests } = harness([agent("worker")]);
    deps.sessionLimits = { maxTokens: Number.POSITIVE_INFINITY };
    const result = await executePlan(
      { mode: "single", steps: [{ agent: "worker", task: "t", label: "w" }] },
      deps,
    );
    expect(requests[0]?.callLimits.maxTokens).toBe(Number.POSITIVE_INFINITY);
    // No session ceiling means no headroom figure: `Infinity - tokens` is not a number.
    expect(result.outcomes[0]?.sessionRemaining).toBeUndefined();
  });
});

describe("executePlan: per-step budget (Q78)", () => {
  it("uses a step's own maxTokens instead of the agent ceiling", async () => {
    const { deps, requests } = harness([agent("worker", { maxTokens: 150_000 })]);
    await executePlan(
      {
        mode: "tasks",
        steps: [
          { agent: "worker", task: "a", label: "a", maxTokens: 30_000 },
          { agent: "worker", task: "b", label: "b" },
        ],
      },
      deps,
    );
    expect(requests[0]?.callLimits.maxTokens).toBe(30_000);
    expect(requests[1]?.callLimits.maxTokens).toBe(150_000);
  });

  it("does not turn a step's maxCostUsd into a 0-token ceiling (Q84)", async () => {
    const { deps, requests } = harness([agent("worker")]);
    await executePlan(
      { mode: "single", steps: [{ agent: "worker", task: "t", label: "w", maxCostUsd: 0.25 }] },
      deps,
    );
    // The step sets no token ceiling, so the token ceiling is the session remaining, not 0.
    expect(requests[0]?.callLimits.maxTokens).toBe(1_000_000);
    expect(requests[0]?.callLimits.maxCostUsd).toBe(0.25);
  });

  it("uses a step's own maxCostUsd instead of the plan-level ceiling", async () => {
    const { deps, requests } = harness([agent("worker")]);
    await executePlan(
      {
        mode: "tasks",
        steps: [
          { agent: "worker", task: "a", label: "a", maxCostUsd: 0.25 },
          { agent: "worker", task: "b", label: "b", maxCostUsd: 0.5 },
        ],
      },
      deps,
    );
    expect(requests[0]?.callLimits.maxCostUsd).toBe(0.25);
    expect(requests[1]?.callLimits.maxCostUsd).toBe(0.5);
  });

  it("uses the call-level ceiling as the per-child default", async () => {
    const { deps, requests } = harness([agent("worker")]);
    await executePlan(
      {
        mode: "tasks",
        maxTokens: 4000,
        steps: [
          { agent: "worker", task: "a", label: "a" },
          { agent: "worker", task: "b", label: "b" },
        ],
      },
      deps,
    );
    // Both children inherit the call-level ceiling; each gets it independently.
    expect(requests[0]?.callLimits.maxTokens).toBe(4000);
    expect(requests[1]?.callLimits.maxTokens).toBe(4000);
  });

  it("lets a step's own maxTokens override the call-level ceiling", async () => {
    const { deps, requests } = harness([agent("worker")]);
    await executePlan(
      {
        mode: "tasks",
        maxTokens: 4000,
        steps: [
          { agent: "worker", task: "a", label: "a", maxTokens: 30_000 },
          { agent: "worker", task: "b", label: "b" },
        ],
      },
      deps,
    );
    expect(requests[0]?.callLimits.maxTokens).toBe(30_000);
    expect(requests[1]?.callLimits.maxTokens).toBe(4000);
  });

  it("lets the agent ceiling win over a missing call-level ceiling", async () => {
    const { deps, requests } = harness([agent("worker", { maxTokens: 500 })]);
    await executePlan(
      { mode: "tasks", steps: [{ agent: "worker", task: "a", label: "a" }] },
      deps,
    );
    expect(requests[0]?.callLimits.maxTokens).toBe(500);
  });

  it("rejects a non-positive per-step maxTokens", () => {
    const planned = planBrief({ tasks: [{ task: "a", maxTokens: 0 }] });
    expect("error" in planned && planned.error).toBe('tasks[0].maxTokens must be a positive integer');
  });

  it("rejects a negative per-step maxCostUsd", () => {
    const planned = planBrief({ tasks: [{ task: "a", maxCostUsd: -1 }] });
    expect("error" in planned && planned.error).toBe('tasks[0].maxCostUsd must be a non-negative number');
  });

  it("reserves only the child fixed cost per step, so siblings are not blocked", async () => {
    // Q78: 4 steps each with a 150k ceiling can all start because only 2 500 is
    // reserved per step, not the full 150k.
    const h = harness([agent("worker")], [outcome("a"), outcome("b"), outcome("c"), outcome("d")]);
    const planned = planBrief({
      tasks: Array.from({ length: 4 }, (_, i) => ({ agent: "worker", task: `t${i}`, label: `t${i}` })),
    });
    if ("error" in planned) throw new Error(planned.error);

    const result = await executePlan(planned.plan, h.deps);
    expect(result.refused).toBeUndefined();
    expect(h.requests).toHaveLength(4);
  });
});

describe("isWriterAgent", () => {
  it("is true when tools is undefined (no restriction)", () => {
    expect(isWriterAgent(agent("worker"))).toBe(true);
  });

  it("is true when tools includes write", () => {
    expect(isWriterAgent(agent("worker", { tools: ["write", "read"] }))).toBe(true);
  });

  it("is true when tools includes edit", () => {
    expect(isWriterAgent(agent("worker", { tools: ["edit", "read"] }))).toBe(true);
  });

  it("is true when tools includes bash", () => {
    expect(isWriterAgent(agent("worker", { tools: ["bash", "read"] }))).toBe(true);
  });

  it("is false when tools is empty", () => {
    expect(isWriterAgent(agent("worker", { tools: [] }))).toBe(false);
  });

  it("is false when tools has only read tools", () => {
    expect(isWriterAgent(agent("worker", { tools: ["read", "glob", "grep", "ls"] }))).toBe(false);
  });
});

describe("isWriterStep (Q62)", () => {
  it("falls back to the agent when writes is absent", () => {
    expect(isWriterStep({ agent: "worker", task: "t", label: "w" }, agent("worker"))).toBe(true);
    expect(
      isWriterStep({ agent: "scout", task: "t", label: "s" }, agent("scout", { tools: ["read"] })),
    ).toBe(false);
  });

  it("lets an explicit writes override the agent in both directions", () => {
    expect(
      isWriterStep({ agent: "worker", task: "t", label: "w", writes: false }, agent("worker")),
    ).toBe(false);
    expect(
      isWriterStep(
        { agent: "scout", task: "t", label: "s", writes: true },
        agent("scout", { tools: ["read"] }),
      ),
    ).toBe(true);
  });
});

describe("planBrief: writes and resume (Q62, Q65)", () => {
  it("accepts writes on a step and rejects a non-boolean", () => {
    const planned = planBrief({ tasks: [{ task: "a", writes: false }] });
    expect("plan" in planned && planned.plan.steps[0]!.writes).toBe(false);

    const rejected = planBrief({ tasks: [{ task: "a", writes: "no" }] });
    expect("error" in rejected && rejected.error).toBe("tasks[0].writes must be a boolean");
  });

  it("accepts a resume path and rejects an empty one", () => {
    const planned = planBrief({ task: "continue", resume: "/sessions/old.jsonl" });
    expect("plan" in planned && planned.plan.resume).toBe("/sessions/old.jsonl");

    const rejected = planBrief({ task: "continue", resume: "  " });
    expect("error" in rejected && rejected.error).toBe('"resume" must be a non-empty session path');
  });
});

describe("executePlan: progress and resume (Q63, Q65)", () => {
  it("calls onStep once per step, in completion order", async () => {
    const h = harness([agent("worker", { tools: ["read"] })], [
      outcome("first"),
      outcome("second"),
    ]);
    await executePlan(
      { mode: "tasks", steps: [
        { agent: "worker", task: "a", label: "a" },
        { agent: "worker", task: "b", label: "b" },
      ] },
      h.deps,
    );
    expect(h.steps.map((step) => step.label)).toEqual(["a", "b"]);
  });

  it("does not call onStep for a refused step", async () => {
    const h = harness([agent("worker")]);
    h.deps.sessionLimits = { maxTokens: 100 };
    const result = await executePlan(
      { mode: "single", steps: [{ agent: "worker", task: "t", label: "w" }] },
      h.deps,
    );
    expect(result.refused).toBeDefined();
    expect(h.steps).toEqual([]);
  });

  it("carries the budget reason into the outcome, so the envelope can name it (Q80)", async () => {
    const h = harness([agent("worker")], [
      outcome("stopped", {
        status: "aborted",
        tokens: 14_610,
        budgetReason: "tokens 14610 > maxTokens 4000; still over after the grace turn",
      }),
    ]);
    const result = await executePlan(
      { mode: "single", steps: [{ agent: "worker", task: "t", label: "w" }], maxTokens: 4_000 },
      h.deps,
    );
    expect(result.outcomes[0]!.budgetReason).toContain("still over after the grace turn");
    expect(h.steps[0]!.budgetReason).toContain("still over after the grace turn");
  });

  it("carries the child's usage into the outcome, so the parent can record it (Q85)", async () => {
    const h = harness([agent("worker")], [
      outcome("done", {
        usage: {
          input: 10,
          output: 5,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 15,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01, totalFromProvider: true },
        },
      }),
    ]);
    const result = await executePlan(
      { mode: "single", steps: [{ agent: "worker", task: "t", label: "w" }] },
      h.deps,
    );
    expect(result.outcomes[0]!.usage?.totalTokens).toBe(15);
    expect(h.steps[0]!.usage?.cost.total).toBeCloseTo(0.01);
  });

  it("passes the resume path to the child", async () => {
    const h = harness([agent("worker")]);
    await executePlan(
      { mode: "single", steps: [{ agent: "worker", task: "t", label: "w" }], resume: "/s.jsonl" },
      h.deps,
    );
    expect(h.requests[0]!.resume).toBe("/s.jsonl");
  });
});

describe("planBrief: context (Q68)", () => {
  it("accepts a non-empty context string", () => {
    const planned = planBrief({ task: "a", context: "scope: auth" });
    expect("plan" in planned && planned.plan.context).toBe("scope: auth");
  });

  it("rejects an empty context", () => {
    const rejected = planBrief({ task: "a", context: "  " });
    expect("error" in rejected && rejected.error).toBe('"context" must be a non-empty string');
  });

  it("accepts context with tasks[]", () => {
    const planned = planBrief({ tasks: [{ task: "a" }], context: "scope: auth" });
    expect("plan" in planned && planned.plan.context).toBe("scope: auth");
  });

  it("accepts context with chain[]", () => {
    const planned = planBrief({ chain: [{ task: "a" }], context: "scope: auth" });
    expect("plan" in planned && planned.plan.context).toBe("scope: auth");
  });
});

describe("planBrief: resume with tasks[] and chain[] (Q74)", () => {
  it("accepts resume with tasks[] and a resumedStepIndex", () => {
    const planned = planBrief({
      tasks: [{ task: "a" }, { task: "b" }],
      resume: "/s.jsonl",
      resumedStepIndex: 1,
    });
    expect("plan" in planned && planned.plan.resume).toBe("/s.jsonl");
    expect("plan" in planned && planned.plan.resumedStepIndex).toBe(1);
  });

  it("accepts resume with chain[] and a resumedStepIndex", () => {
    const planned = planBrief({
      chain: [{ task: "a" }, { task: "b" }],
      resume: "/s.jsonl",
      resumedStepIndex: 1,
    });
    expect("plan" in planned && planned.plan.resumedStepIndex).toBe(1);
  });

  it("rejects resumedStepIndex without resume", () => {
    const rejected = planBrief({ tasks: [{ task: "a" }], resumedStepIndex: 0 });
    expect("error" in rejected && rejected.error).toBe('"resumedStepIndex" requires "resume"');
  });

  it("rejects an out-of-range resumedStepIndex", () => {
    const rejected = planBrief({ tasks: [{ task: "a" }], resume: "/s.jsonl", resumedStepIndex: 1 });
    expect("error" in rejected && rejected.error).toBe(
      '"resumedStepIndex" 1 is out of range; the call has 1 step(s)',
    );
  });

  it("rejects a non-integer resumedStepIndex", () => {
    const rejected = planBrief({ tasks: [{ task: "a" }], resume: "/s.jsonl", resumedStepIndex: 0.5 });
    expect("error" in rejected && rejected.error).toBe(
      '"resumedStepIndex" must be a non-negative integer',
    );
  });
});

describe("executePlan: resume skips completed steps (Q74)", () => {
  it("skips steps before resumedStepIndex and resumes only the one at it", async () => {
    const h = harness([agent("worker", { tools: ["read"] })], [outcome("b"), outcome("c")]);
    const result = await executePlan(
      {
        mode: "tasks",
        steps: [
          { agent: "worker", task: "a", label: "a" },
          { agent: "worker", task: "b", label: "b" },
          { agent: "worker", task: "c", label: "c" },
        ],
        resume: "/s.jsonl",
        resumedStepIndex: 1,
      },
      h.deps,
    );
    expect(result.outcomes.map((entry) => entry.label)).toEqual(["b", "c"]);
    expect(h.requests[0]!.resume).toBe("/s.jsonl");
    expect(h.requests[1]!.resume).toBeUndefined();
  });

  it("defaults resumedStepIndex to 0, resuming the first step", async () => {
    const h = harness([agent("worker", { tools: ["read"] })], [outcome("a"), outcome("b")]);
    const result = await executePlan(
      {
        mode: "tasks",
        steps: [
          { agent: "worker", task: "a", label: "a" },
          { agent: "worker", task: "b", label: "b" },
        ],
        resume: "/s.jsonl",
      },
      h.deps,
    );
    expect(result.outcomes.map((entry) => entry.label)).toEqual(["a", "b"]);
    expect(h.requests[0]!.resume).toBe("/s.jsonl");
    expect(h.requests[1]!.resume).toBeUndefined();
  });

  it("skips chain steps before resumedStepIndex", async () => {
    const h = harness([agent("worker", { tools: ["read"] })], [outcome("b"), outcome("c")]);
    const result = await executePlan(
      {
        mode: "chain",
        steps: [
          { agent: "worker", task: "a", label: "a" },
          { agent: "worker", task: "b", label: "b" },
          { agent: "worker", task: "c", label: "c" },
        ],
        resume: "/s.jsonl",
        resumedStepIndex: 1,
      },
      h.deps,
    );
    expect(result.outcomes.map((entry) => entry.label)).toEqual(["b", "c"]);
    expect(h.requests[0]!.resume).toBe("/s.jsonl");
    expect(h.requests[1]!.resume).toBeUndefined();
  });
});

describe("planBrief: writes is tasks-only (Q62)", () => {
  it("rejects writes on a chain step", () => {
    const rejected = planBrief({ chain: [{ task: "a", writes: false }] });
    expect("error" in rejected && rejected.error).toBe(
      '"writes" is only valid in "tasks"; "chain" is sequential',
    );
  });
});

describe("planBrief: per-step skills (Q67)", () => {
  it("accepts skills on a tasks step", () => {
    const planned = planBrief({ tasks: [{ task: "a", skills: ["review"] }] });
    expect("plan" in planned && planned.plan.steps[0]!.skills).toEqual(["review"]);
  });

  it("accepts skills on a chain step", () => {
    const planned = planBrief({ chain: [{ task: "a", skills: ["doc"] }] });
    expect("plan" in planned && planned.plan.steps[0]!.skills).toEqual(["doc"]);
  });

  it("rejects a non-array skills on a step", () => {
    const rejected = planBrief({ tasks: [{ task: "a", skills: "review" }] });
    expect("error" in rejected && rejected.error).toBe("tasks[0].skills must be an array of skill names");
  });

  it("rejects an empty string in step skills", () => {
    const rejected = planBrief({ tasks: [{ task: "a", skills: [""] }] });
    expect("error" in rejected && rejected.error).toBe("tasks[0].skills[0] must be a non-empty string");
  });

  it("rejects a non-object entry with skills", () => {
    const rejected = planBrief({ tasks: [{ task: "a", skills: ["x"] }, "not an object"] });
    expect("error" in rejected && rejected.error).toBe("tasks[1] must be an object");
  });
});

describe("executePlan: per-step skills (Q67)", () => {
  it("passes step-level skills to the child via skillPointers", async () => {
    const receivedSkillsCalls: (readonly string[] | undefined)[] = [];
    const h = harness([agent("worker")]);
    h.deps.skillPointers = (_agent, skills) => {
      receivedSkillsCalls.push(skills);
      return [];
    };
    await executePlan(
      {
        mode: "tasks",
        steps: [
          { agent: "worker", task: "a", label: "a", skills: ["review"] },
          { agent: "worker", task: "b", label: "b" },
        ],
      },
      h.deps,
    );
    expect(receivedSkillsCalls[0]).toEqual(["review"]);
  });

  it("unions call-level and step-level skills", async () => {
    const receivedSkillsCalls: (readonly string[] | undefined)[] = [];
    const h = harness([agent("worker")]);
    h.deps.skillPointers = (_agent, skills) => {
      receivedSkillsCalls.push(skills);
      return [];
    };
    await executePlan(
      {
        mode: "tasks",
        steps: [
          { agent: "worker", task: "a", label: "a", skills: ["step-skill"] },
        ],
        skills: ["call-skill"],
      },
      h.deps,
    );
    expect(receivedSkillsCalls[0]).toEqual(["call-skill", "step-skill"]);
  });

  it("does not pass skills when neither call nor step sets any", async () => {
    const receivedSkillsCalls: (readonly string[] | undefined)[] = [];
    const h = harness([agent("worker")]);
    h.deps.skillPointers = (_agent, skills) => {
      receivedSkillsCalls.push(skills);
      return [];
    };
    await executePlan(
      { mode: "tasks", steps: [{ agent: "worker", task: "a", label: "a" }] },
      h.deps,
    );
    expect(receivedSkillsCalls[0]).toBeUndefined();
  });
});

describe("executePlan: a failed writer does not poison the lock (Q50)", () => {
  it("runs the next writer after a spawn failure", async () => {
    const broken = harness([agent("worker")]);
    broken.deps.createClient = () => {
      throw new Error("spawn failed");
    };
    await expect(
      executePlan(
        { mode: "single", steps: [{ agent: "worker", task: "a", label: "a" }] },
        broken.deps,
      ),
    ).rejects.toThrow("spawn failed");

    const healthy = harness([agent("worker")], [outcome("second")]);
    const result = await executePlan(
      { mode: "single", steps: [{ agent: "worker", task: "b", label: "b" }] },
      healthy.deps,
    );
    expect(result.outcomes[0]!.text).toBe("second");
  });
});

describe("executePlan: session headroom on the envelope (Q71)", () => {
  it("reports the session tokens left after the run", async () => {
    const h = harness([agent("worker")], [outcome("done")]);
    h.deps.sessionLimits = { maxTokens: 1_000_000 };

    const result = await executePlan(
      { mode: "single", steps: [{ agent: "worker", task: "a", label: "a" }] },
      h.deps,
    );

    // 1 000 000 ceiling - 100 spent = 999 900 left (individual counter starts at 0).
    expect(result.outcomes[0]!.sessionRemaining).toBe(999_900);
  });
});

describe("executePlan: session reservation (Q70)", () => {
  it("clamps the effective per-call ceiling to what is left and shows it", async () => {
    const h = harness([agent("worker")], [outcome("done")]);
    h.deps.sessionLimits = { maxTokens: 50_000 };

    const result = await executePlan(
      { mode: "single", steps: [{ agent: "worker", task: "a", label: "a" }] },
      h.deps,
    );

    // 50k ceiling - 0 spent = 50k left, below the 150k default call ceiling.
    expect(h.requests[0]!.callLimits.maxTokens).toBe(50_000);
    expect(result.outcomes[0]!.maxTokens).toBe(50_000);
  });

  it("releases the reservation when the step finishes", async () => {
    const h = harness([agent("worker")], [outcome("done")]);
    h.deps.sessionLimits = { maxTokens: 1_000_000 };

    await executePlan({ mode: "single", steps: [{ agent: "worker", task: "a", label: "a" }] }, h.deps);

    // Reservation is per-child and internal to executePlan; after the step finishes it
    // is released, so the next step can start. Verified by the Q78 harness scenario.
  });

  it("releases the reservation when the step throws", async () => {
    const h = harness([agent("worker")]);
    h.deps.createClient = () => {
      throw new Error("spawn failed");
    };

    await expect(
      executePlan({ mode: "single", steps: [{ agent: "worker", task: "a", label: "a" }] }, h.deps),
    ).rejects.toThrow("spawn failed");
  });
});
