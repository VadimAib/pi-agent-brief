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
  RUN_RECORD,
  appendBudget,
  appendChildUsage,
  appendRun,
  readJobRecords,
  readRunRecords,
  restoreBudget,
  restoreJobs,
  summarizeRuns,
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

describe("appendRun", () => {
  it("writes under the run record type", () => {
    const target = sink();
    appendRun(target, { label: "scout", status: "ok", tokens: 100, at: 7 });
    expect(target.entries[0]?.type).toBe(RUN_RECORD);
    expect(target.entries[0]?.data).toEqual({ label: "scout", status: "ok", tokens: 100, at: 7 });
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

describe("readRunRecords", () => {
  it("returns run records in order and skips everything else", () => {
    const entries: CustomEntryLike[] = [
      custom(RUN_RECORD, { label: "a", status: "ok", tokens: 1, at: 1 }),
      { type: "message" },
      custom(BUDGET_RECORD, { tokens: 1 }),
      custom(RUN_RECORD, { label: "b", status: "timeout", tokens: 2, at: 2 }),
    ];
    expect(readRunRecords(entries).map((record) => record.label)).toEqual(["a", "b"]);
  });

  it("skips a record that is missing its required fields", () => {
    const entries: CustomEntryLike[] = [
      custom(RUN_RECORD, { label: "a" }),
      custom(RUN_RECORD, "not an object"),
    ];
    expect(readRunRecords(entries)).toEqual([]);
  });

  it("defaults a missing timestamp to zero rather than inventing one", () => {
    const entries: CustomEntryLike[] = [custom(RUN_RECORD, { label: "a", status: "ok", tokens: 1 })];
    expect(readRunRecords(entries)[0]?.at).toBe(0);
  });
});

describe("summarizeRuns (Q71)", () => {
  const run = (label: string, tokens: number, cost: number | undefined, at: number, status = "ok") => ({
    label,
    status,
    tokens,
    ...(cost === undefined ? {} : { cost }),
    at,
  });

  it("aggregates per label and totals the session", () => {
    const summary = summarizeRuns([
      run("scout", 100, 0.01, 1),
      run("scout", 200, 0.02, 3),
      run("worker", 50, 0.005, 2),
    ]);
    expect(summary.runs).toBe(3);
    expect(summary.tokens).toBe(350);
    expect(summary.cost).toBeCloseTo(0.035);
    expect(summary.byLabel.map((entry) => entry.label)).toEqual(["scout", "worker"]);
    expect(summary.byLabel[0]).toMatchObject({ runs: 2, tokens: 300, lastAt: 3 });
  });

  it("keeps the last status by time, not by input order", () => {
    const summary = summarizeRuns([run("scout", 1, 0, 9, "ok"), run("scout", 1, 0, 4, "timeout")]);
    expect(summary.byLabel[0]!.lastStatus).toBe("ok");
  });

  it("poisons the total when one run reported no cost", () => {
    const summary = summarizeRuns([run("scout", 1, 0.01, 1), run("worker", 1, undefined, 2)]);
    expect(summary.cost).toBeUndefined();
    expect(summary.byLabel.find((entry) => entry.label === "worker")!.cost).toBeUndefined();
  });

  it("returns an empty summary for no records", () => {
    expect(summarizeRuns([])).toEqual({ runs: 0, tokens: 0, cost: 0, byLabel: [] });
  });
});

describe("job records (Q72)", () => {
  const entry = (data: unknown) => ({ type: "custom", customType: "agent-brief:job", data });

  it("reads a valid job record and skips a malformed one", () => {
    const records = readJobRecords([
      entry({ jobId: "j1", status: "completed", label: "scout", tokens: 42, sessionFile: "/s.jsonl", at: 7 }),
      entry({ jobId: "j2", status: "nonsense", at: 1 }),
      entry({ status: "running" }),
      { type: "custom", customType: "agent-brief:record", data: { jobId: "j3", status: "running" } },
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
