/**
 * tests/forks-ceiling.test.ts — forks raised by the 2026-12-19 improvement review, pinned
 * as they behave today.
 *
 * A fork is an open decision with two or more options. This file records what the code
 * does, so a fork the code already answers stops needing a human and a fork it does not
 * answer stays visibly open. Nothing here changes production code: a failing test means
 * the behaviour differs from the record, not that the test is wrong.
 *
 *   C1  Does the session ceiling hold under `tasks[]` concurrency?
 *   C2  Does a step refuse to start when the remaining budget is below the child's
 *       measured fixed cost?
 *   C3  Is there a read surface for accumulated session spend?
 *   C4  Do background jobs survive a parent restart?
 *
 * C1 is answered by Q78: per-child budget isolation. Each step reserves only
 * CHILD_FIXED_COST_TOKENS from the session budget, so siblings don't block each other
 * from starting. Each child is independently capped at its own callLimits.maxTokens by
 * runChild. C2 is Pinned: the code answers it and the answer is "yes". C3 and C4 are
 * Absent: the feature does not exist, and the negative assertion is the evidence.
 */

import { describe, expect, it, vi } from "vitest";
import type { AgentConfig } from "../src/agents.ts";
import type { RunOutcome, RunRequest } from "../src/runner.ts";
import { executePlan, planBrief, type DispatchDeps } from "../src/tool.ts";

const mocks = vi.hoisted(() => ({
  runChild: vi.fn(),
  createClient: vi.fn(() => ({})),
}));

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
  return { ...actual, getAgentDir: vi.fn(() => "/nonexistent/agent-dir") };
});

vi.mock("../src/runner.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/runner.ts")>();
  return { ...actual, runChild: mocks.runChild, createClient: mocks.createClient };
});

import agentExtension from "../src/index.ts";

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

function outcome(text: string, tokens = 100): RunOutcome {
  return {
    status: "ok",
    text,
    tokens,
    cost: 0,
    contextPercent: 5,
    sessionFile: "/s.jsonl",
    stderr: "",
  };
}

/**
 * A dispatch harness whose `runChild` spends its effective per-call ceiling and updates the
 * shared session counter the way the real runner does (`src/runner.ts:409-410`): usage
 * arrives after the child has already spent.
 */
function ceilingHarness(opts: { sessionMaxTokens: number }) {
  const requests: RunRequest[] = [];
  const deps: DispatchDeps = {
    cwd: "/project",
    sessionLimits: { maxTokens: opts.sessionMaxTokens },
    maxConcurrent: 4,
    // Read-only agent: a writer would serialize through the Q50 mutex and hide the race.
    resolveAgent: (name) => agent(name, { tools: ["read"] }),
    skillPointers: () => [],
    createClient: () => ({}) as never,
    runChild: async (request) => {
      requests.push(request);
      // The real child spends over time: usage reaches the counter on `message_end`
      // (src/runner.ts:409-410), long after the step started. Yielding here models that
      // gap, so every lane reaches the check before any spend is recorded.
      await Promise.resolve();
      return outcome("done", request.callLimits.maxTokens);
    },
    now: () => 0,
  };
  return { deps, requests };
}

describe("C1 — does the session ceiling hold under tasks[] concurrency? (Q70)", () => {
  it("starts all steps: each reserves only the child fixed cost, not its full ceiling", async () => {
    // Q78: per-child budget isolation. Each step reserves only CHILD_FIXED_COST_TOKENS
    // (2 500) from the session budget, so 4 concurrent steps can all start with only
    // 10 000 reserved. Each child is independently capped at its own callLimits.maxTokens
    // by runChild (src/runner.ts), not by upfront reservation.
    const { deps, requests } = ceilingHarness({ sessionMaxTokens: 200_000 });
    const planned = planBrief({ tasks: [{ task: "a" }, { task: "b" }, { task: "c" }, { task: "d" }] });
    if ("error" in planned) throw new Error(planned.error);

    const result = await executePlan(planned.plan, deps);

    // All 4 steps start: reservation is 4 x 2 500 = 10 000, well under the 200k ceiling.
    expect(requests).toHaveLength(4);
    expect(result.refused).toBeUndefined();
    // Each child's enforcement ceiling is the session remaining (the default is unlimited,
    // Q84), clamped only to what the session has left at start time. Siblings do not block
    // each other from starting.
    for (const request of requests) {
      expect(request.callLimits.maxTokens).toBeGreaterThanOrEqual(150_000);
    }
    // Each child reports its own tokens (individual counters, not a shared session counter).
    for (const outcome of result.outcomes) {
      expect(outcome.tokens).toBeGreaterThan(0);
    }
  });
});

describe("TD-7 — withReservation restores captured value (withReservation bug fix)", () => {
  it("releases reservation after concurrent steps so a second batch can start", async () => {
    // TD-7: withReservation must restore the reserved value captured before `await`,
    // not recompute it in `finally`. Under parallel steps, recompute can corrupt the
    // session reservation counter. Two batches of concurrent steps must both start.
    const { deps, requests } = ceilingHarness({ sessionMaxTokens: 200_000 });

    // First batch: 4 concurrent steps
    const planned1 = planBrief({ tasks: [{ task: "a" }, { task: "b" }, { task: "c" }, { task: "d" }] });
    if ("error" in planned1) throw new Error(planned1.error);
    const result1 = await executePlan(planned1.plan, deps);
    expect(result1.refused).toBeUndefined();
    expect(requests).toHaveLength(4);

    // Second batch: if the reservation counter was corrupted by the first batch,
    // these steps would be refused because reserved tokens were never released.
    const planned2 = planBrief({ tasks: [{ task: "e" }, { task: "f" }] });
    if ("error" in planned2) throw new Error(planned2.error);
    const result2 = await executePlan(planned2.plan, deps);
    expect(result2.refused).toBeUndefined();
    expect(requests).toHaveLength(6);
  });
});

describe("C2 — does a step refuse to start below the child's fixed cost? (Q70)", () => {
  it("refuses when the remaining budget cannot cover the measured fixed cost", async () => {
    // The measured child fixed cost is 1 900-2 500 tokens. One token of headroom is far
    // below it, so the step is refused, not started.
    const { deps, requests } = ceilingHarness({ sessionMaxTokens: 2_000 });
    const planned = planBrief({ task: "a" });
    if ("error" in planned) throw new Error(planned.error);

    const result = await executePlan(planned.plan, deps);

    expect(requests).toHaveLength(0);
    expect(result.refused).toContain("child fixed cost");
  });
});

type Handler = (...args: any[]) => any;

interface Api {
  api: any;
  handlers: Record<string, Handler[]>;
  tool: (name?: string) => any;
  commands: string[];
}

function makeApi(): Api {
  const handlers: Record<string, Handler[]> = {};
  const definitions: Record<string, any> = {};
  const commands: string[] = [];
  const api = {
    on: vi.fn((event: string, handler: Handler) => {
      (handlers[event] ??= []).push(handler);
      return () => {};
    }),
    registerTool: vi.fn((tool: any) => {
      definitions[tool.name] = tool;
    }),
    registerCommand: vi.fn((name: string) => {
      commands.push(name);
    }),
    registerEntryRenderer: vi.fn(),
    registerFlag: vi.fn(),
    getFlag: vi.fn((name: string) => (name === "agent-sync" ? "true" : undefined)),
    appendUsage: vi.fn(),
    appendEntry: vi.fn(),
    events: { on: vi.fn(), emit: vi.fn() },
    ui: { notify: vi.fn() },
  };
  return { api, handlers, tool: (name = "agent") => definitions[name], commands };
}

const ctx = {
  cwd: process.cwd(),
  model: { provider: "p", id: "m" },
  thinkingLevel: "low",
  sessionManager: { getBranch: () => [] },
};

async function setup(branch: unknown[] = []): Promise<Api> {
  const made = makeApi();
  agentExtension(made.api);
  await made.handlers.session_start![0]!({}, { ...ctx, sessionManager: { getBranch: () => branch } });
  return made;
}

describe("C3 — is there a read surface for accumulated session spend?", () => {
  it("registers /agent-cancel alongside /agents (Q85)", async () => {
    const { commands } = await setup();
    expect(commands).toEqual(["agents", "agent-cancel"]);
  });
});

describe("C4 — do background jobs survive a parent restart?", () => {
  const jobEntry = (data: Record<string, unknown>) => ({
    type: "custom",
    customType: "agent:job",
    data,
  });

  it("recovers a job from the branch and reports it as interrupted (Q72)", async () => {
    mocks.runChild.mockImplementation(async () => outcome("done"));

    const first = await setup();
    const started = await first.tool().execute(
      "call-1",
      { task: "a", background: true },
      undefined,
      undefined,
      ctx,
    );
    const jobId = started.structuredContent.jobId as string;
    expect(jobId).toMatch(/^agent-/);

    // The branch a crashed parent leaves behind: the `running` record appended at start.
    const second = await setup([jobEntry({ jobId, status: "running", at: 1 })]);
    const collected = await second.tool("agent-result").execute(
      "call-2",
      { jobId },
      undefined,
      undefined,
      ctx,
    );

    expect(collected.isError).toBe(true);
    expect(collected.content[0].text).toContain("interrupted");
  });

  it("keeps a completed job's metadata but not its digest", async () => {
    const jobId = "agent-1-abc";
    const second = await setup([
      jobEntry({ jobId, status: "completed", label: "scout", tokens: 42, sessionFile: "/s.jsonl", at: 2 }),
    ]);
    const collected = await second.tool("agent-result").execute(
      "call-2",
      { jobId },
      undefined,
      undefined,
      ctx,
    );

    expect(collected.content[0].text).toContain("digest not retained");
    expect(collected.content[0].text).toContain("/s.jsonl");
    expect(collected.structuredContent.status).toBe("completed");
  });
});
