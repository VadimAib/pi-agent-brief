/**
 * tests/compaction.test.ts — F7: compaction must not reset the session budget.
 *
 * Compaction rewrites `session.state.messages`; anything derived from message sums
 * resets to zero. The budget lives in durable `appendEntry` records, so a restored
 * session must recover the real spend, not start at zero. This test makes F7
 * unambiguous: compaction tracking is already handled by appendEntry records; no
 * separate compaction-aware module is needed.
 */

import { describe, expect, it } from "vitest";
import { emptyBudget, type CostBasis } from "../src/budget.ts";
import {
  BUDGET_RECORD,
  appendBudget,
  restoreBudget,
  type CustomEntryLike,
} from "../src/records.ts";

function custom(customType: string, data: unknown): CustomEntryLike {
  return { type: "custom", customType, data };
}

const spent: { tokens: number; cost: number; costBasis: CostBasis; turns: number; overSinceTurn: number } = {
  tokens: 1_100_000,
  cost: 2.5,
  costBasis: "billed",
  turns: 7,
  overSinceTurn: 3,
};

describe("F7 — compaction resilience of the session budget", () => {
  it("recovers the real spend after compaction resets message-derived sums", () => {
    // Simulate a compaction event: the host's message list is rewritten, so any
    // budget derived from counting messages would start at zero. The durable
    // appendEntry record still carries the real spend.
    const entries = [custom(BUDGET_RECORD, spent)];
    const restored = restoreBudget(entries);
    expect("state" in restored).toBe(true);
    if ("state" in restored) {
      expect(restored.state.tokens).toBe(spent.tokens);
      expect(restored.state.cost).toBe(spent.cost);
      expect(restored.state.turns).toBe(spent.turns);
      expect(restored.state.overSinceTurn).toBe(spent.overSinceTurn);
    }
  });

  it("starts at zero only when no budget entry exists at all (fresh session)", () => {
    const restored = restoreBudget([]);
    expect("state" in restored).toBe(true);
    if ("state" in restored) {
      expect(restored.state).toEqual(emptyBudget());
    }
  });

  it("survives an append-only history where an older entry is stale", () => {
    const entries = [
      custom(BUDGET_RECORD, { tokens: 100, turns: 1, costBasis: "billed", cost: 0.01 }),
      custom(BUDGET_RECORD, spent),
    ];
    const restored = restoreBudget(entries);
    expect("state" in restored).toBe(true);
    if ("state" in restored) {
      expect(restored.state.tokens).toBe(spent.tokens);
      expect(restored.state.turns).toBe(spent.turns);
    }
  });

  it("refuses a corrupt budget record instead of resetting to zero", () => {
    const restored = restoreBudget([custom(BUDGET_RECORD, { tokens: "lots" })]);
    expect("error" in restored).toBe(true);
    if ("error" in restored) {
      expect(restored.error).toContain('"tokens"');
    }
  });

  it("round-trips through appendBudget then restoreBudget", () => {
    const entries: CustomEntryLike[] = [];
    appendBudget(
      {
        appendUsage() {},
        appendEntry: (type, data) =>
          entries.push({ type: "custom", customType: type, data }),
      },
      spent,
    );
    const restored = restoreBudget(entries);
    expect("state" in restored).toBe(true);
    if ("state" in restored) {
      expect(restored.state.tokens).toBe(spent.tokens);
    }
  });
});
