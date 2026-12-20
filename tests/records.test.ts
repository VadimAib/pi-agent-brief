/**
 * records.test.ts — the two host calls and the restore path. The restore case that matters
 * is the corrupt record: starting at zero would hand back a budget the session already
 * spent.
 */

import type { UsageRecord } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { emptyBudget, type BudgetState } from "../src/budget.ts";
import {
  BUDGET_RECORD,
  appendBudget,
  appendChildUsage,
  appendStepEntry,
  readJobRecords,
  restoreBudget,
  restoreJobs,
  type CustomEntryLike,
  type HostUsage,
  type RecordSink,
} from "../src/records.ts";

function sink(): RecordSink & { usages: UsageRecord[]; entries: Array<{ type: string; data?: unknown }> } {
  const usages: UsageRecord[] = [];
  const entries: Array<{ type: string; data?: unknown }> = [];
  return {
    usages,
    entries,
    appendUsage(record) {
      usages.push(record);
    },
    appendEntry(customType, data) {
      entries.push({ type: customType, data });
    },
  };
}

const usage: HostUsage = {
  input: 10,
  output: 20,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 30,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.02, totalFromProvider: true },
};

function custom(customType: string, data: unknown): CustomEntryLike {
  return { type: "custom", customType, data };
}

describe("appendChildUsage", () => {
  it("records the child's spend under kind subagent", () => {
    const target = sink();
    appendChildUsage(target, usage, "anthropic", "claude-sonnet-4");
    expect(target.usages).toHaveLength(1);
    expect(target.usages[0]).toMatchObject({
      kind: "subagent",
      provider: "anthropic",
      model: "claude-sonnet-4",
    });
    expect(target.usages[0]?.usage).toBe(usage);
  });

  it("carries an optional note", () => {
    const target = sink();
    appendChildUsage(target, usage, "p", "m", "scout run");
    expect(target.usages[0]?.note).toBe("scout run");
  });

  it("omits the note key when there is none", () => {
    const target = sink();
    appendChildUsage(target, usage, "p", "m");
    expect("note" in (target.usages[0] ?? {})).toBe(false);
  });
});

describe("appendStepEntry (Q80)", () => {
  it("appends the child's display block under type agent-step", () => {
    const target = sink();
    const data = {
      label: "scout",
      status: "ok",
      tokens: 123,
      maxTokens: null,
      cost: 0.02,
      contextPercent: 4,
      sessionFile: "/sessions/x.jsonl",
      sessionRemaining: 999877,
      preview: "digest preview",
      previewTruncated: false,
    };
    appendStepEntry(target, data);
    expect(target.entries).toHaveLength(1);
    expect(target.entries[0]).toEqual({ type: "agent-step", data });
  });
});

describe("appendBudget / restoreBudget", () => {
  const state: BudgetState = {
    tokens: 1234,
    cost: 0.5,
    costBasis: "billed",
    turns: 3,
    overSinceTurn: 2,
  };

  it("round-trips through an entry", () => {
    const target = sink();
    appendBudget(target, state);
    expect(target.entries[0]?.type).toBe(BUDGET_RECORD);
    const restored = restoreBudget([custom(BUDGET_RECORD, target.entries[0]?.data)]);
    expect(restored).toEqual({ state });
  });

  it("starts at zero when the branch has no budget entry", () => {
    expect(restoreBudget([])).toEqual({ state: emptyBudget() });
    expect(restoreBudget([custom("other:thing", { tokens: 5 })])).toEqual({ state: emptyBudget() });
  });

  it("takes the last entry, because the branch is append-only", () => {
    const restored = restoreBudget([
      custom(BUDGET_RECORD, { tokens: 1, turns: 1, costBasis: "billed", cost: 0 }),
      custom(BUDGET_RECORD, { tokens: 9, turns: 2, costBasis: "billed", cost: 0 }),
    ]);
    expect("state" in restored && restored.state.tokens).toBe(9);
  });

  it("refuses a corrupt record instead of resetting the budget", () => {
    const restored = restoreBudget([custom(BUDGET_RECORD, { tokens: "lots" })]);
    expect("error" in restored).toBe(true);
    expect("error" in restored && restored.error).toContain('"tokens"');
  });

  it("refuses a missing record body", () => {
    expect("error" in restoreBudget([custom(BUDGET_RECORD, undefined)])).toBe(true);
  });
});

describe("job records (Q72)", () => {
  const entry = (data: unknown) => ({ type: "custom", customType: "agent:job", data });

  it("reads a valid job record and skips a malformed one", () => {
    const records = readJobRecords([
      entry({ jobId: "j1", status: "completed", label: "scout", tokens: 42, sessionFile: "/s.jsonl", at: 7 }),
      entry({ jobId: "j2", status: "nonsense", at: 1 }),
      entry({ status: "running" }),
      { type: "custom", customType: "agent:record", data: { jobId: "j3", status: "running" } },
    ]);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ jobId: "j1", status: "completed", tokens: 42, sessionFile: "/s.jsonl" });
  });

  it("keeps the last record per job", () => {
    const restored = restoreJobs([
      { jobId: "j1", status: "running", at: 1 },
      { jobId: "j1", status: "completed", at: 2 },
    ]);
    expect(restored).toHaveLength(1);
    expect(restored[0]!.status).toBe("completed");
  });

  it("turns a running job into interrupted, because nothing will finish it", () => {
    const restored = restoreJobs([{ jobId: "j1", status: "running", at: 1 }]);
    expect(restored[0]!.status).toBe("interrupted");
  });
});
