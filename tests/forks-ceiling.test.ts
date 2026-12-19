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
 *   C3  Is there a read surface for accumulated session spend (`/brief-usage`)?
 *   C4  Do background jobs survive a parent restart?
 *
 * C1 and C2 are Pinned: the code answers them and the answer is "no". C3 and C4 are
 * Absent: the feature does not exist, and the negative assertion is the evidence.
 */

import { describe, expect, it, vi } from "vitest";
import type { AgentConfig } from "../src/agents.ts";
import { emptyBudget } from "../src/budget.ts";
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

import briefExtension from "../src/index.ts";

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
function ceilingHarness(opts: { sessionMaxTokens: number; startTokens: number }) {
  const requests: RunRequest[] = [];
  const counter = { state: { ...emptyBudget(), tokens: opts.startTokens }, reserved: 0 };
  const deps: DispatchDeps = {
    cwd: "/project",
    sessionLimits: { maxTokens: opts.sessionMaxTokens },
    counter,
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
      const spend = request.callLimits.maxTokens;
      counter.state = { ...counter.state, tokens: counter.state.tokens + spend };
      return outcome("done", spend);
    },
    now: () => 0,
  };
  return { deps, requests, counter };
}

describe("C1 — does the session ceiling hold under tasks[] concurrency? (Q70)", () => {
  it("reserves the worst case per in-flight step, so spent never exceeds the ceiling", async () => {
    // 200k session ceiling, 4 concurrent steps, 150k per call (DEFAULT_CALL_MAX_TOKENS).
    const { deps, requests, counter } = ceilingHarness({
      sessionMaxTokens: 200_000,
      startTokens: 0,
    });
    const planned = planBrief({ tasks: [{ task: "a" }, { task: "b" }, { task: "c" }, { task: "d" }] });
    if ("error" in planned) throw new Error(planned.error);

    const result = await executePlan(planned.plan, deps);

    // Two steps fit: 150k reserved, then the remaining 50k clamped. The other two are refused.
    expect(requests).toHaveLength(2);
    expect(requests[1]!.callLimits.maxTokens).toBe(50_000);
    expect(result.refused).toBeDefined();
    // The hard ceiling holds: 150k + 50k = 200k, never 600k.
    expect(counter.state.tokens).toBe(200_000);
    expect(counter.state.tokens).toBeLessThanOrEqual(deps.sessionLimits.maxTokens);
  });
});

describe("C2 — does a step refuse to start below the child's fixed cost? (Q70)", () => {
  it("refuses when the remaining budget cannot cover the measured fixed cost", async () => {
    // The measured child fixed cost is 1 900-2 500 tokens (.dev/ARCHITECTURE.md, "Token
    // budget"). One token of headroom is far below it, so the step is refused, not started.
    const { deps, requests } = ceilingHarness({ sessionMaxTokens: 200_000, startTokens: 199_999 });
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
    registerFlag: vi.fn(),
    getFlag: vi.fn(() => undefined),
    appendUsage: vi.fn(),
    appendEntry: vi.fn(),
    events: { on: vi.fn(), emit: vi.fn() },
    ui: { notify: vi.fn() },
  };
  return { api, handlers, tool: (name = "brief") => definitions[name], commands };
}

const ctx = {
  cwd: process.cwd(),
  model: { provider: "p", id: "m" },
  thinkingLevel: "low",
  sessionManager: { getBranch: () => [] },
};

async function setup(branch: unknown[] = []): Promise<Api> {
  const made = makeApi();
  briefExtension(made.api);
  await made.handlers.session_start![0]!({}, { ...ctx, sessionManager: { getBranch: () => branch } });
  return made;
}

describe("C3 — is there a read surface for accumulated session spend?", () => {
  it("registers /brief-usage alongside /agents (Q71)", async () => {
    const { commands } = await setup();
    expect(commands).toEqual(["agents", "brief-usage"]);
  });
});

describe("C4 — do background jobs survive a parent restart?", () => {
  const jobEntry = (data: Record<string, unknown>) => ({
    type: "custom",
    customType: "agent-brief:job",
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
    expect(jobId).toMatch(/^brief-/);

    // The branch a crashed parent leaves behind: the `running` record appended at start.
    const second = await setup([jobEntry({ jobId, status: "running", at: 1 })]);
    const collected = await second.tool("brief-result").execute(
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
    const jobId = "brief-1-abc";
    const second = await setup([
      jobEntry({ jobId, status: "completed", label: "scout", tokens: 42, sessionFile: "/s.jsonl", at: 2 }),
    ]);
    const collected = await second.tool("brief-result").execute(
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
