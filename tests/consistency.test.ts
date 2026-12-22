/**
 * tests/consistency.test.ts — invariants that span two modules.
 *
 * Two concepts have a second implementation on purpose: `ui.ts` cannot import `tool.ts`
 * (the layer rule), and the TUI header is built from `details` while the text envelope is
 * built from `outcome`. Neither pair is compared anywhere else, so a change to one side
 * would leave the other silently stale. These tests turn that drift into a failure.
 */

import { describe, expect, it } from "vitest";
import type { AgentConfig } from "../src/agents.ts";
import { envelopeLine, formatResult, type BriefOutcome } from "../src/result.ts";
import { isWriterAgent, isWriterStep, planBrief, type AgentStep } from "../src/tool.ts";
import { CALL_SHAPES, renderCallText, renderResultText } from "../src/ui.ts";
import type { BriefDetails } from "../src/result.ts";

function outcome(extra: Partial<BriefOutcome> = {}): BriefOutcome {
  return {
    label: "scout",
    status: "ok",
    tokens: 12_400,
    maxTokens: 150_000,
    cost: 0.0123,
    contextPercent: 8,
    sessionFile: "/sessions/child.jsonl",
    text: "digest",
    ...extra,
  };
}

function detailsOf(value: BriefOutcome): BriefDetails {
  return { ...formatResult(value).structuredContent, text: value.text };
}

describe("envelope: the text and the TUI header agree", () => {
  it("renders the same line for a complete outcome", () => {
    const value = outcome();
    expect(renderResultText(detailsOf(value), false)).toBe(envelopeLine(value));
  });

  it("agrees when cost, context and session are unknown", () => {
    const value = outcome({ cost: undefined, contextPercent: undefined, sessionFile: undefined });
    expect(renderResultText(detailsOf(value), false)).toBe(envelopeLine(value));
  });

  it("agrees with and without the session headroom (Q71)", () => {
    const known = outcome({ sessionRemaining: 588_000 });
    expect(renderResultText(detailsOf(known), false)).toBe(envelopeLine(known));
    expect(envelopeLine(known)).toContain("left=588000");

    const unknown = outcome();
    expect(renderResultText(detailsOf(unknown), false)).toBe(envelopeLine(unknown));
    expect(envelopeLine(unknown)).not.toContain("left=");
  });

  it("agrees on every status", () => {
    for (const status of ["ok", "timeout", "aborted", "error"] as const) {
      const value = outcome({ status });
      expect(renderResultText(detailsOf(value), false)).toBe(envelopeLine(value));
    }
  });
});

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

describe("writer rule: the call line and the dispatcher agree", () => {
  const agents: Record<string, AgentConfig> = {
    worker: agent("worker"),
    scout: agent("scout", { tools: ["read", "glob", "grep", "ls"] }),
  };
  const isWriter = (name: string): boolean => {
    const found = agents[name];
    return found === undefined ? true : isWriterAgent(found);
  };

  for (const name of Object.keys(agents)) {
    for (const writes of [undefined, false, true] as const) {
      it(`${name} with writes=${String(writes)}`, () => {
        const step: AgentStep = {
          agent: name,
          task: "t",
          label: "step",
          ...(writes === undefined ? {} : { writes }),
        };
        const marked = renderCallText({ tasks: [step] }, isWriter).includes("step*");
        expect(marked).toBe(isWriterStep(step, agents[name]!));
      });
    }
  }
});

describe("catalog: every call shape it shows is a call planBrief accepts (Q115)", () => {
  /** `agent({task: "..."})` -> `{task: "x"}`, so the printed example can be validated. */
  function shapeArgs(shape: string): unknown {
    const body = shape.replace(/^agent\(/, "").replace(/\)$/, "");
    const json = body.replace(/([{,]\s*)([A-Za-z_]\w*)\s*:/g, '$1"$2":').replace(/"\.\.\."/g, '"x"');
    return JSON.parse(json);
  }

  it("accepts every shape the catalog prints", () => {
    expect(CALL_SHAPES.length).toBeGreaterThan(0);
    for (const shape of CALL_SHAPES) {
      expect(planBrief(shapeArgs(shape)), shape).toHaveProperty("plan");
    }
  });

  it("covers all three modes, in the order the tool documents them", () => {
    const modes = CALL_SHAPES.map((shape) => {
      const result = planBrief(shapeArgs(shape));
      return "plan" in result ? result.plan.mode : "rejected";
    });
    expect(modes).toEqual(["single", "tasks", "chain"]);
  });
});
