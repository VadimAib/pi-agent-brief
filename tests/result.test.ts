/**
 * result.test.ts — the envelope and truncation. `cost=unavailable` is the case that
 * matters: a provider reporting no cost must not look like one reporting zero (Q33).
 */

import { describe, expect, it } from "vitest";
import { Value } from "typebox/value";
import {
  agentOutputSchema,
  agentToolOutputSchema,
  budgetLine,
  envelopeLine,
  formatDuration,
  formatResult,
  JOB_STATUSES,
  jobStatusSchema,
  type BriefOutcome,
} from "../src/result.ts";

function outcome(extra: Partial<BriefOutcome> = {}): BriefOutcome {
  return {
    label: "scout",
    status: "ok",
    tokens: 12_400,
    maxTokens: 150_000,
    cost: 0.0123,
    contextPercent: 8,
    sessionFile: "/sessions/a.jsonl",
    text: "the digest",
    ...extra,
  };
}

describe("formatDuration (Q107)", () => {
  it("prints seconds under a minute", () => {
    expect(formatDuration(0)).toBe("0s");
    expect(formatDuration(12_400)).toBe("12s");
  });

  it("prints minutes and hours", () => {
    expect(formatDuration(59_600)).toBe("1m00s");
    expect(formatDuration(65_000)).toBe("1m05s");
    expect(formatDuration(3_600_000)).toBe("1h00m");
    expect(formatDuration(3_930_000)).toBe("1h05m");
  });

  it("never prints a negative duration", () => {
    expect(formatDuration(-5)).toBe("0s");
  });
});

describe("envelopeLine", () => {
  it("labels every field, so a missing one is visible", () => {
    expect(envelopeLine(outcome())).toBe(
      "[scout ok tokens=12400/150000 cost=$0.0123 ctx=8% session=/sessions/a.jsonl]",
    );
  });

  it("prints the elapsed time when the run reported one (Q107)", () => {
    expect(envelopeLine(outcome({ durationMs: 12_400 }))).toContain("ok dur=12s tokens=");
  });

  it("omits dur= when the run never reported a duration", () => {
    expect(envelopeLine(outcome())).not.toContain("dur=");
  });

  it("says cost=unavailable rather than printing a zero", () => {
    expect(envelopeLine(outcome({ cost: undefined }))).toContain("cost=unavailable");
  });

  it("prints a reported zero as a zero", () => {
    expect(envelopeLine(outcome({ cost: 0 }))).toContain("cost=$0.0000");
  });

  it("marks unknown context and session instead of omitting them", () => {
    const line = envelopeLine(outcome({ contextPercent: undefined, sessionFile: undefined }));
    expect(line).toContain("ctx=?");
    expect(line).toContain("session=none");
  });

  it("rounds the context percentage", () => {
    expect(envelopeLine(outcome({ contextPercent: 8.6 }))).toContain("ctx=9%");
  });

  it("carries the status through", () => {
    expect(envelopeLine(outcome({ status: "timeout" }))).toContain(" timeout ");
  });

  it("prints the overshoot when the grace turn crossed the ceiling (Q80)", () => {
    const line = envelopeLine(outcome({ status: "aborted", tokens: 14_610, maxTokens: 4_000 }));
    expect(line).toContain("tokens=14610/4000 over=+10610");
  });

  it("prints no overshoot when the ceiling held", () => {
    expect(envelopeLine(outcome({ tokens: 4_000, maxTokens: 4_000 }))).not.toContain("over=");
  });

  it("prints no ceiling when the run was unlimited (Q84)", () => {
    const line = envelopeLine(outcome({ maxTokens: Number.POSITIVE_INFINITY }));
    expect(line).toContain("tokens=12400 ");
    expect(line).not.toContain("tokens=12400/");
    expect(line).not.toContain("over=");
  });
});

describe("budgetLine (Q80)", () => {
  it("names why the budget ended the run", () => {
    expect(budgetLine(outcome({ budgetReason: "tokens 14610 > maxTokens 4000" }))).toBe(
      "[budget] tokens 14610 > maxTokens 4000",
    );
  });

  it("is absent when the agent ended the run", () => {
    expect(budgetLine(outcome())).toBeUndefined();
  });
});

describe("formatResult", () => {
  it("puts the envelope first, then the body", () => {
    const formatted = formatResult(outcome());
    expect(formatted.content.split("\n")[0]).toBe(envelopeLine(outcome()));
    expect(formatted.content).toContain("the digest");
    expect(formatted.truncated).toBe(false);
  });

  it("truncates by lines and names the original size", () => {
    const text = Array.from({ length: 50 }, (_, i) => `line ${i}`).join("\n");
    const formatted = formatResult(outcome({ text }), { maxLines: 10 });
    expect(formatted.truncated).toBe(true);
    expect(formatted.content).toContain("[truncated: 50 lines,");
    expect(formatted.content).toContain("line 0");
    expect(formatted.content).not.toContain("line 49");
  });

  it("truncates by bytes", () => {
    const formatted = formatResult(outcome({ text: "x".repeat(5000) }), { maxBytes: 1000 });
    expect(formatted.truncated).toBe(true);
  });

  it("uses null rather than undefined in structuredContent, because it must be JSON", () => {
    const formatted = formatResult(
      outcome({ cost: undefined, contextPercent: undefined, sessionFile: undefined }),
    );
    expect(formatted.structuredContent.cost).toBeNull();
    expect(formatted.structuredContent.contextPercent).toBeNull();
    expect(formatted.structuredContent.sessionFile).toBeNull();
    expect(JSON.parse(JSON.stringify(formatted.structuredContent))).toEqual(
      formatted.structuredContent,
    );
  });

  it("carries durationMs in structuredContent (Q107)", () => {
    const formatted = formatResult(outcome({ durationMs: 12_400 }));
    expect(formatted.structuredContent.durationMs).toBe(12_400);
    expect(Value.Check(agentToolOutputSchema, formatted.structuredContent)).toBe(true);
  });

  it("reports truncation in structuredContent too", () => {
    const formatted = formatResult(outcome({ text: "a\nb\nc" }), { maxLines: 1 });
    expect(formatted.structuredContent.truncated).toBe(true);
  });

  it("puts the budget reason on its own line after the envelope (Q80)", () => {
    const formatted = formatResult(
      outcome({ status: "aborted", tokens: 14_610, maxTokens: 4_000, budgetReason: "still over after the grace turn" }),
    );
    const [first, second] = formatted.content.split("\n");
    expect(first).toContain("over=+10610");
    expect(second).toBe("[budget] still over after the grace turn");
    expect(formatted.structuredContent.over).toBe(10_610);
    expect(formatted.structuredContent.budgetReason).toBe("still over after the grace turn");
  });

  it("reports over=0 and budgetReason=null when the ceiling held", () => {
    const formatted = formatResult(outcome());
    expect(formatted.structuredContent.over).toBe(0);
    expect(formatted.structuredContent.budgetReason).toBeNull();
  });

  it("uses null for an unlimited ceiling, because Infinity is not JSON (Q84)", () => {
    const formatted = formatResult(outcome({ maxTokens: Number.POSITIVE_INFINITY }));
    expect(formatted.structuredContent.maxTokens).toBeNull();
    expect(formatted.structuredContent.over).toBe(0);
    expect(JSON.parse(JSON.stringify(formatted.structuredContent))).toEqual(
      formatted.structuredContent,
    );
  });
});

describe("agentOutputSchema", () => {
  it("declares every status the tool can return", () => {
    const status = agentOutputSchema.properties.status as { anyOf: Array<{ const: string }> };
    expect(status.anyOf.map((entry) => entry.const)).toEqual([
      "ok",
      "timeout",
      "aborted",
      "error",
    ]);
  });

  it("requires the fields a codemode script branches on", () => {
    expect(agentOutputSchema.required).toContain("status");
    expect(agentOutputSchema.required).toContain("tokens");
    expect(agentOutputSchema.required).toContain("cost");
  });
});

describe("agentToolOutputSchema: job replies", () => {
  it("accepts a background start and every job lifecycle status", () => {
    for (const status of JOB_STATUSES) {
      expect(Value.Check(jobStatusSchema, { jobId: "agent-1", status })).toBe(true);
    }
  });

  it("accepts either a step envelope or a job status", () => {
    expect(Value.Check(agentToolOutputSchema, { jobId: "agent-1", status: "accepted" })).toBe(true);
    expect(Value.Check(agentToolOutputSchema, formatResult(outcome()).structuredContent)).toBe(true);
  });

  it("does not accept a job reply as a step envelope", () => {
    expect(Value.Check(agentOutputSchema, { jobId: "agent-1", status: "accepted" })).toBe(false);
  });
});

describe("agentOutputSchema: steps (Q64)", () => {  it("declares an optional steps array of the same shape", () => {
    const steps = agentOutputSchema.properties.steps as { type: string; items: { properties: Record<string, unknown> } };
    expect(steps.type).toBe("array");
    expect(Object.keys(steps.items.properties)).toContain("label");
    expect(Object.keys(steps.items.properties)).toContain("status");
    expect(Object.keys(steps.items.properties)).toContain("sessionFile");
  });

  it("does not require steps, so a single call stays valid", () => {
    expect(agentOutputSchema.required).not.toContain("steps");
  });
});
