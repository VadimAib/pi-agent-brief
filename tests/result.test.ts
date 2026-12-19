/**
 * result.test.ts — the envelope and truncation. `cost=unavailable` is the case that
 * matters: a provider reporting no cost must not look like one reporting zero (Q33).
 */

import { describe, expect, it } from "vitest";
import { briefOutputSchema, envelopeLine, formatResult, type BriefOutcome } from "../src/result.ts";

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

describe("envelopeLine", () => {
  it("labels every field, so a missing one is visible", () => {
    expect(envelopeLine(outcome())).toBe(
      "[scout ok tokens=12400/150000 cost=$0.0123 ctx=8% session=/sessions/a.jsonl]",
    );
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

  it("reports truncation in structuredContent too", () => {
    const formatted = formatResult(outcome({ text: "a\nb\nc" }), { maxLines: 1 });
    expect(formatted.structuredContent.truncated).toBe(true);
  });
});

describe("briefOutputSchema", () => {
  it("declares every status the tool can return", () => {
    const status = briefOutputSchema.properties.status as { anyOf: Array<{ const: string }> };
    expect(status.anyOf.map((entry) => entry.const)).toEqual([
      "ok",
      "timeout",
      "aborted",
      "denied",
      "error",
      "refused",
    ]);
  });

  it("requires the fields a codemode script branches on", () => {
    expect(briefOutputSchema.required).toContain("status");
    expect(briefOutputSchema.required).toContain("tokens");
    expect(briefOutputSchema.required).toContain("cost");
  });
});

describe("briefOutputSchema: steps (Q64)", () => {
  it("declares an optional steps array of the same shape", () => {
    const steps = briefOutputSchema.properties.steps as { type: string; items: { properties: Record<string, unknown> } };
    expect(steps.type).toBe("array");
    expect(Object.keys(steps.items.properties)).toContain("label");
    expect(Object.keys(steps.items.properties)).toContain("status");
    expect(Object.keys(steps.items.properties)).toContain("sessionFile");
  });

  it("does not require steps, so a single call stays valid", () => {
    expect(briefOutputSchema.required).not.toContain("steps");
  });
});
