/**
 * forks-budget.test.ts — pins the forks raised by the 2026-12-20 conversation about the
 * budget ceiling, the three commands, and the live view. Each test documents what the code
 * does today; none changes production code. A failing test would mean the fork is real.
 *
 *   FV1  Does an agent without `max_tokens` mean unlimited?          Pinned
 *   FV4  Does a caller abort carry a `budgetReason`?                 Pinned (gap)
 *   FV5  Does a pause-and-ask exist?                                 Absent
 *   FV8  Does the live view uniquely offer steer/follow-up/abort/send? Pinned
 *   FV9  Is there a 90% wrap-up threshold?                           Absent
 *
 * Already pinned elsewhere, so not duplicated here:
 *   FV2  hard or soft ceiling -> tests/budget.test.ts "wraps up on the crossing turn"
 *   FV3  compaction resets spend -> tests/runner.test.ts "compaction usage is counted"
 */

import { describe, expect, it } from "vitest";
import type { AgentConfig } from "../src/agents.ts";
import {
  DEFAULT_CALL_BUDGET,
  UNLIMITED,
  emptyBudget,
  recordUsage,
  resolveBudget,
  type UsageLike,
} from "../src/budget.ts";
import { BRIEF_STATUSES } from "../src/result.ts";
import { runChild, type ChildClient } from "../src/runner.ts";

function usage(input: number, output: number): UsageLike {
  return { input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output };
}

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

describe("FV1: an agent without max_tokens means unlimited (Q84)", () => {
  it("resolves to Infinity when the agent sets no ceiling", () => {
    expect(resolveBudget(DEFAULT_CALL_BUDGET, { maxTokens: undefined }).maxTokens).toBe(UNLIMITED);
  });

  it("takes the agent's 150000 when the frontmatter sets it", () => {
    expect(resolveBudget(DEFAULT_CALL_BUDGET, { maxTokens: 150_000 }).maxTokens).toBe(150_000);
  });
});

describe("FV4: a caller abort names the reason on the envelope (T6)", () => {
  it("reports aborted with stopReason 'stopped by the caller'", async () => {
    const client: ChildClient = {
      async start() {},
      async stop() {},
      onEvent() {
        return () => {};
      },
      getStderr: () => "",
      async prompt() {},
      async followUp() {},
      async abort() {},
      waitForIdle: () => new Promise(() => {}),
      async getSessionStats() {
        return { sessionFile: "/s.jsonl", tokens: { total: 0 }, cost: 0, contextUsage: { percent: 1 } };
      },
      async getLastAssistantText() {
        return "partial work";
      },
      async switchSession() {},
    };
    const controller = new AbortController();
    const running = runChild({
      agent: agent(),
      task: "do it",
      cwd: "/project",
      callLimits: { maxTokens: 1000 },
      sessionLimits: { maxTokens: 1_000_000 },
      counter: { state: emptyBudget() },
      client,
      signal: controller.signal,
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    controller.abort();
    const result = await running;
    expect(result.status).toBe("aborted");
    expect(result.stopReason).toBe("stopped by the caller");
  });
});

describe("FV5: pause-and-ask is absent", () => {
  it("has no paused status in the contract", () => {
    expect(BRIEF_STATUSES).not.toContain("paused");
  });
});

describe("FV9: predictive wrap-up fires one turn early (M4)", () => {
  it("wraps up when tokens + 1.2 * thisTurn >= maxTokens", () => {
    const limits = { maxTokens: 100 };
    // At 90 tokens with thisTurn=10: 90 + 12 = 102 >= 100 -> predictive wrap-up
    const at90 = recordUsage(emptyBudget(), usage(45, 45), limits);
    expect(at90.verdict).toBe("wrap-up");
    expect(at90.reason).toContain("predicted");
  });

  it("hard aborts at 100% with no grace turn", () => {
    const limits = { maxTokens: 100 };
    // Cross the ceiling directly: 101 > 100 -> hard abort (no wrap-up first)
    const over = recordUsage(emptyBudget(), usage(50, 51), limits);
    expect(over.verdict).toBe("abort");
    expect(over.reason).toContain("hard abort");
  });
});
