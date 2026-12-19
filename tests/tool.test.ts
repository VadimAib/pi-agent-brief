/**
 * tool.test.ts — mode validation and dispatch. The validation surface is the widest in the
 * project, so every rejection gets its own case: a mode that silently degrades is worse
 * than one that refuses.
 */

import { describe, expect, it } from "vitest";
import type { AgentConfig } from "../src/agents.ts";
import { emptyBudget } from "../src/budget.ts";
import type { RunOutcome, RunRequest } from "../src/runner.ts";
import { isWriterAgent, MAX_STEPS, executePlan, planBrief, type DispatchDeps } from "../src/tool.ts";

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
  counter: { state: ReturnType<typeof emptyBudget> };
}

function harness(agents: AgentConfig[], runs: RunOutcome[] = []): Harness {
  const requests: RunRequest[] = [];
  const counter = { state: emptyBudget() };
  let index = 0;
  const deps: DispatchDeps = {
    cwd: "/project",
    sessionLimits: { maxTokens: 1_000_000 },
    counter,
    resolveAgent: (name) => agents.find((entry) => entry.name === name),
    skillPointers: () => [],
    createClient: () => ({}) as never,
    runChild: async (request) => {
      requests.push(request);
      const next = runs[index] ?? outcome(`done ${index}`);
      index += 1;
      return next;
    },
    now: () => 0,
  };
  return { deps, requests, counter };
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

describe("planBrief: options", () => {
  it("accepts skills, ceilings and a timeout", () => {
    const result = planBrief({
      task: "a",
      skills: ["review"],
      maxTokens: 1000,
      maxCostUsd: 0.5,
      timeoutMs: 30_000,
    });
    expect("plan" in result && result.plan).toMatchObject({
      skills: ["review"],
      maxTokens: 1000,
      maxCostUsd: 0.5,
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

  it("rejects a non-positive ceiling and a non-positive timeout", () => {
    expect(planBrief({ task: "a", maxTokens: 0 })).toEqual({
      error: '"maxTokens" must be a positive integer',
    });
    expect(planBrief({ task: "a", maxCostUsd: -1 })).toEqual({
      error: '"maxCostUsd" must be a non-negative number',
    });
    expect(planBrief({ task: "a", timeoutMs: 0 })).toEqual({
      error: '"timeoutMs" must be a positive integer',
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
    const { deps, requests, counter } = harness([agent("worker")]);
    counter.state = { tokens: 2_000_000, cost: 0, costBasis: "billed", turns: 5, overSinceTurn: 1 };
    const result = await executePlan({ mode: "single", steps: [{ agent: "worker", task: "t", label: "w" }] }, deps);
    expect(requests).toHaveLength(0);
    expect(result.refused).toContain("session budget exhausted");
    expect(result.outcomes).toEqual([]);
  });

  it("stops a chain at the step that exhausts the budget", async () => {
    const { deps, requests, counter } = harness([agent("worker")], [outcome("a"), outcome("b")]);
    const original = deps.runChild;
    deps.runChild = async (request) => {
      const result = await original(request);
      counter.state = { tokens: 2_000_000, cost: 0, costBasis: "billed", turns: 1, overSinceTurn: 1 };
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

  it("resolves the per-call ceiling as call over agent over the constant", async () => {
    const { deps, requests } = harness([agent("worker", { maxTokens: 500 })]);
    await executePlan(
      { mode: "single", steps: [{ agent: "worker", task: "t", label: "w" }], maxTokens: 900 },
      deps,
    );
    expect(requests[0]?.callLimits.maxTokens).toBe(900);
  });

  it("falls back to the agent ceiling when the call sets none", async () => {
    const { deps, requests } = harness([agent("worker", { maxTokens: 500 })]);
    await executePlan({ mode: "single", steps: [{ agent: "worker", task: "t", label: "w" }] }, deps);
    expect(requests[0]?.callLimits.maxTokens).toBe(500);
  });

  it("falls back to the global constant when neither sets one", async () => {
    const { deps, requests } = harness([agent("worker")]);
    await executePlan({ mode: "single", steps: [{ agent: "worker", task: "t", label: "w" }] }, deps);
    expect(requests[0]?.callLimits.maxTokens).toBe(150_000);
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
