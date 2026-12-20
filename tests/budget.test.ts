/**
 * budget.test.ts — the ceiling arithmetic. Every case here is a guarantee the project
 * sells: the ceiling fires, it fires exactly once per grace turn, and it cannot be
 * disabled by a malformed figure.
 */

import { describe, expect, it } from "vitest";
import {
  DEFAULT_CALL_BUDGET,
  DEFAULT_SESSION_BUDGET,
  MAX_COST_FLAG,
  MAX_TOKENS_FLAG,
  UNLIMITED,
  addUsage,
  checkSessionBudget,
  ceilingOrNull,
  emptyBudget,
  formatCost,
  formatTokens,
  parseBudgetState,
  recordUsage,
  resolveBudget,
  serializeBudget,
  unenforcedCostCeiling,
  usageTokens,
  type BudgetScope,
  type BudgetState,
  type TurnResult,
  type UsageLike,
  type UsageTotals,
} from "../src/budget.ts";

function usage(input: number, output: number, cost?: number, billed = true): UsageLike {
  const base: UsageLike = { input, output, cacheRead: 0, cacheWrite: 0 };
  if (cost !== undefined) base.cost = { total: cost, totalFromProvider: billed };
  return base;
}

/** Fold a list of turns through `recordUsage` and return the last result. */
function run(turns: UsageLike[], limits: BudgetScope, from: BudgetState = emptyBudget()): TurnResult {
  let state = from;
  let last: TurnResult = { state, verdict: "ok" };
  for (const turn of turns) {
    last = recordUsage(state, turn, limits);
    state = last.state;
  }
  return last;
}

/** A full host-shaped usage record, for `addUsage` (Q85). */
function totals(input: number, output: number, cost: number, billed = true): UsageTotals {
  return {
    input,
    output,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: input + output,
    cost: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      total: cost,
      ...(billed ? { totalFromProvider: true } : {}),
    },
  };
}

describe("addUsage (Q85)", () => {
  it("sums the components and the total", () => {
    const sum = addUsage(totals(10, 5, 0.01), totals(20, 7, 0.02));
    expect(sum.input).toBe(30);
    expect(sum.output).toBe(12);
    expect(sum.totalTokens).toBe(42);
    expect(sum.cost.total).toBeCloseTo(0.03);
  });

  it("keeps a total billed only when both turns are billed", () => {
    expect(addUsage(totals(1, 1, 0.01, true), totals(1, 1, 0.01, true)).cost.totalFromProvider).toBe(true);
    expect(
      addUsage(totals(1, 1, 0.01, true), totals(1, 1, 0.01, false)).cost.totalFromProvider,
    ).toBeUndefined();
  });

  it("returns the second record when the first is absent", () => {
    const one = totals(1, 1, 0.01);
    expect(addUsage(undefined, one)).toBe(one);
  });

  it("treats a missing cost object as zero", () => {
    const noCost = {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
    } as UsageTotals;
    expect(addUsage(noCost, totals(1, 1, 0.01)).cost.total).toBeCloseTo(0.01);
  });
});

describe("usageTokens", () => {
  it("prefers the host's totalTokens", () => {
    expect(usageTokens({ input: 1, output: 2, cacheRead: 3, cacheWrite: 4, totalTokens: 100 })).toBe(100);
  });

  it("sums the four components when totalTokens is absent", () => {
    expect(usageTokens({ input: 1, output: 2, cacheRead: 3, cacheWrite: 4 })).toBe(10);
  });

  it("clamps a non-finite count to 0, so NaN cannot disable the ceiling", () => {
    expect(usageTokens({ input: Number.NaN, output: 5, cacheRead: 0, cacheWrite: 0 })).toBe(5);
    expect(usageTokens({ input: Number.POSITIVE_INFINITY, output: 5, cacheRead: 0, cacheWrite: 0 })).toBe(5);
    expect(usageTokens({ input: -100, output: 5, cacheRead: 0, cacheWrite: 0 })).toBe(5);
    expect(usageTokens({ input: Number.NaN, output: Number.NaN, cacheRead: 0, cacheWrite: 0 })).toBe(0);
  });

  it("ignores a non-finite totalTokens and falls back to the sum", () => {
    expect(usageTokens({ input: 1, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: Number.NaN })).toBe(3);
  });
});

describe("resolveBudget", () => {
  it("takes the call layer over the agent layer over the global constant", () => {
    expect(resolveBudget({ maxTokens: 100 }, { maxTokens: 200 }, { maxTokens: 300 }).maxTokens).toBe(300);
    expect(resolveBudget({ maxTokens: 100 }, { maxTokens: 200 }).maxTokens).toBe(200);
    expect(resolveBudget({ maxTokens: 100 }).maxTokens).toBe(100);
  });

  it("resolves each field independently", () => {
    const resolved = resolveBudget({ maxTokens: 100, maxCostUsd: 1 }, undefined, { maxTokens: 300 });
    expect(resolved.maxTokens).toBe(300);
    expect(resolved.maxCostUsd).toBe(1);
  });

  it("lets a lower layer supply a cost ceiling the higher one omits", () => {
    const resolved = resolveBudget({ maxTokens: 100 }, { maxCostUsd: 0.5 }, { maxTokens: 300 });
    expect(resolved).toEqual({ maxTokens: 300, maxCostUsd: 0.5 });
  });

  it("omits maxCostUsd entirely when no layer sets it", () => {
    expect("maxCostUsd" in resolveBudget({ maxTokens: 100 })).toBe(false);
  });

  it("carries the documented defaults: no ceiling (Q84)", () => {
    expect(DEFAULT_CALL_BUDGET.maxTokens).toBe(UNLIMITED);
    expect(DEFAULT_SESSION_BUDGET.maxTokens).toBe(UNLIMITED);
    expect(DEFAULT_CALL_BUDGET.maxCostUsd).toBeUndefined();
    expect(DEFAULT_SESSION_BUDGET.maxCostUsd).toBeUndefined();
  });
});

describe("unlimited (Q84)", () => {
  it("formatTokens omits the ceiling when there is none", () => {
    expect(formatTokens(12_400, UNLIMITED)).toBe("tokens=12400");
    expect(formatTokens(12_400, 150_000)).toBe("tokens=12400/150000");
  });

  it("ceilingOrNull converts Infinity to null, because Infinity is not JSON", () => {
    expect(ceilingOrNull(UNLIMITED)).toBeNull();
    expect(ceilingOrNull(150_000)).toBe(150_000);
  });

  it("recordUsage never wraps up or aborts without a ceiling", () => {
    const result = run([usage(10_000_000, 10_000_000)], { maxTokens: UNLIMITED });
    expect(result.verdict).toBe("ok");
    expect(result.state.overSinceTurn).toBeUndefined();
    expect(result.reason).toBeUndefined();
  });
});

describe("recordUsage: token ceiling", () => {
  const limits: BudgetScope = { maxTokens: 100 };

  it("stays ok under the ceiling", () => {
    const result = run([usage(10, 10)], limits);
    expect(result.verdict).toBe("ok");
    expect(result.state.tokens).toBe(20);
    expect(result.reason).toBeUndefined();
  });

  it("treats the ceiling as inclusive", () => {
    expect(run([usage(50, 50)], limits).verdict).toBe("ok");
    expect(run([usage(50, 51)], limits).verdict).toBe("abort");
  });

  it("hard aborts at 100% with no grace turn", () => {
    const first = recordUsage(emptyBudget(), usage(60, 60), limits);
    expect(first.verdict).toBe("abort");
    expect(first.reason).toContain("hard abort at the ceiling");
  });

  it("predictive wrap-up fires one turn before crossing", () => {
    // 40 tokens, under 100: 40 + 1.2*40 = 88 < 100 -> ok
    const ok = recordUsage(emptyBudget(), usage(20, 20), limits);
    expect(ok.verdict).toBe("ok");
    // 90 tokens, under 100: 90 + 1.2*50 = 150 >= 100 -> predictive wrap-up
    const wrap = recordUsage(ok.state, usage(25, 25), limits);
    expect(wrap.verdict).toBe("wrap-up");
    expect(wrap.reason).toContain("predicted");
    // next turn: 110 > 100 -> hard abort
    const abort = recordUsage(wrap.state, usage(10, 10), limits);
    expect(abort.verdict).toBe("abort");
    expect(abort.reason).toContain("hard abort at the ceiling");
  });

  it("records the turn the ceiling was crossed on", () => {
    const first = recordUsage(emptyBudget(), usage(60, 60), limits);
    expect(first.state.overSinceTurn).toBe(1);
  });

  it("accumulates across turns", () => {
    const result = run([usage(10, 10), usage(10, 10), usage(10, 10)], limits);
    expect(result.state.tokens).toBe(60);
    expect(result.state.turns).toBe(3);
    expect(result.verdict).toBe("ok");
  });
});

describe("recordUsage: cost ceiling", () => {
  it("fires only when a ceiling is set", () => {
    const result = run([usage(10, 10, 5)], { maxTokens: 1_000_000 });
    expect(result.verdict).toBe("ok");
    expect(result.state.cost).toBe(5);
  });

  it("hard aborts when the accumulated cost passes the ceiling", () => {
    const result = run([usage(10, 10, 0.03)], { maxTokens: 1_000_000, maxCostUsd: 0.02 });
    expect(result.verdict).toBe("abort");
    expect(result.reason).toBe("cost $0.0300 > maxCostUsd $0.0200; hard abort at the ceiling");
  });

  it("does not fire when the provider reports no cost, and says so", () => {
    const limits: BudgetScope = { maxTokens: 1_000_000, maxCostUsd: 0.01 };
    const result = run([usage(10, 10)], limits);
    expect(result.verdict).toBe("ok");
    expect(result.state.cost).toBeUndefined();
    expect(result.state.costBasis).toBe("unavailable");
    expect(unenforcedCostCeiling(result.state, limits)).toBe(
      "maxCostUsd $0.0100 not enforced: cost=unavailable",
    );
  });

  it("still enforces the token ceiling when the cost is unavailable", () => {
    const result = run([usage(60, 60)], { maxTokens: 100, maxCostUsd: 0.01 });
    expect(result.verdict).toBe("abort");
    expect(result.reason).toContain("tokens 120 > maxTokens 100");
  });

  it("reports both ceilings when both are exceeded", () => {
    const result = run([usage(60, 60, 0.5)], { maxTokens: 100, maxCostUsd: 0.1 });
    expect(result.reason).toBe(
      "tokens 120 > maxTokens 100, cost $0.5000 > maxCostUsd $0.1000; hard abort at the ceiling",
    );
  });
});

describe("recordUsage: cost basis", () => {
  it("keeps a billed cost billed", () => {
    const result = run([usage(10, 10, 0.01, true)], { maxTokens: 1000 });
    expect(result.state.costBasis).toBe("billed");
    expect(result.state.cost).toBeCloseTo(0.01);
  });

  it("downgrades to estimated when any turn is a catalog estimate", () => {
    const result = run([usage(10, 10, 0.01, true), usage(10, 10, 0.01, false)], { maxTokens: 1000 });
    expect(result.state.costBasis).toBe("estimated");
    expect(result.state.cost).toBeCloseTo(0.02);
  });

  it("treats a reported zero as a real figure, not as unavailable", () => {
    const result = run([usage(10, 10, 0, true)], { maxTokens: 1000 });
    expect(result.state.cost).toBe(0);
    expect(result.state.costBasis).toBe("billed");
  });

  it("poisons the total once a turn has no cost, and never recovers", () => {
    const result = run(
      [usage(10, 10, 0.01, true), usage(10, 10), usage(10, 10, 0.01, true)],
      { maxTokens: 1000 },
    );
    expect(result.state.cost).toBeUndefined();
    expect(result.state.costBasis).toBe("unavailable");
  });
});

describe("checkSessionBudget", () => {
  it("allows a session under its ceiling", () => {
    expect(checkSessionBudget(emptyBudget(), DEFAULT_SESSION_BUDGET)).toEqual({ allowed: true });
  });

  it("refuses with the exact figure and the flag name", () => {
    const limits: BudgetScope = { maxTokens: 1_000_000 };
    const state = run([usage(600_000, 500_000)], limits).state;
    const verdict = checkSessionBudget(state, limits);
    expect(verdict.allowed).toBe(false);
    expect(verdict.reason).toBe(
      `session budget exhausted: 1100000 tokens > 1000000 (${MAX_TOKENS_FLAG}); refusing to start`,
    );
  });

  it("never refuses when the session is unlimited (Q84)", () => {
    const state = run([usage(10_000_000, 10_000_000)], DEFAULT_SESSION_BUDGET).state;
    expect(checkSessionBudget(state, DEFAULT_SESSION_BUDGET).allowed).toBe(true);
  });

  it("refuses on the cost ceiling too", () => {
    const state = run([usage(10, 10, 2)], { maxTokens: 1_000_000, maxCostUsd: 1 }).state;
    const verdict = checkSessionBudget(state, { maxTokens: 1_000_000, maxCostUsd: 1 });
    expect(verdict.allowed).toBe(false);
    expect(verdict.reason).toBe(
      `session budget exhausted: $2.0000 > $1.0000 (${MAX_COST_FLAG}); refusing to start`,
    );
  });

  it("allows exactly at the ceiling, because the ceiling is inclusive", () => {
    const limits: BudgetScope = { maxTokens: 1_000_000 };
    const state = run([usage(500_000, 500_000)], limits).state;
    expect(checkSessionBudget(state, limits).allowed).toBe(true);
  });
});

describe("formatCost", () => {
  it("formats a figure and names the missing one", () => {
    expect(formatCost(0)).toBe("$0.0000");
    expect(formatCost(0.0123)).toBe("$0.0123");
    expect(formatCost(undefined)).toBe("unavailable");
  });
});

describe("serializeBudget / parseBudgetState", () => {
  it("round-trips a state with a cost", () => {
    const state = run([usage(10, 10, 0.01, true)], { maxTokens: 1000 }).state;
    const parsed = parseBudgetState(JSON.parse(JSON.stringify(serializeBudget(state))));
    expect(parsed).toEqual({ state });
  });

  it("round-trips an unavailable cost without writing a cost key", () => {
    const state = run([usage(10, 10)], { maxTokens: 1000 }).state;
    const record = serializeBudget(state);
    expect("cost" in record).toBe(false);
    expect(parseBudgetState(JSON.parse(JSON.stringify(record)))).toEqual({ state });
  });

  it("round-trips a crossed ceiling", () => {
    const state = run([usage(60, 60)], { maxTokens: 100 }).state;
    const parsed = parseBudgetState(JSON.parse(JSON.stringify(serializeBudget(state))));
    expect(parsed).toEqual({ state });
    if (!("state" in parsed)) return;
    expect(parsed.state.overSinceTurn).toBe(1);
  });

  it("rejects a corrupt record instead of starting at zero", () => {
    expect(parseBudgetState(null)).toEqual({ error: "budget record must be an object" });
    expect(parseBudgetState([])).toEqual({ error: "budget record must be an object" });
    expect(parseBudgetState({})).toEqual({
      error: 'budget record "tokens" must be a non-negative number',
    });
    expect(parseBudgetState({ tokens: 1, turns: 1.5, costBasis: "billed", cost: 0 })).toEqual({
      error: 'budget record "turns" must be a non-negative integer',
    });
    expect(parseBudgetState({ tokens: 1, turns: 1, costBasis: "guess" })).toEqual({
      error: 'budget record "costBasis" must be "billed", "estimated" or "unavailable"',
    });
    expect(parseBudgetState({ tokens: 1, turns: 1, costBasis: "billed" })).toEqual({
      error: 'budget record "cost" must be a non-negative number',
    });
    expect(
      parseBudgetState({ tokens: 1, turns: 1, costBasis: "billed", cost: 0, overSinceTurn: 1.5 }),
    ).toEqual({ error: 'budget record "overSinceTurn" must be a non-negative integer' });
  });
});

describe("checkSessionBudget: reservations (Q70)", () => {
  const state = { tokens: 100_000, cost: 0, costBasis: "billed" as const, turns: 1, overSinceTurn: undefined };

  it("counts reserved tokens against the ceiling", () => {
    const verdict = checkSessionBudget(state, { maxTokens: 200_000 }, 150_000);
    expect(verdict.allowed).toBe(false);
    expect(verdict.reason).toContain("250000 tokens committed (100000 spent + 150000 reserved)");
  });

  it("allows when spent plus reserved still fits", () => {
    expect(checkSessionBudget(state, { maxTokens: 300_000 }, 150_000).allowed).toBe(true);
  });

  it("keeps the plain message when nothing is reserved", () => {
    const verdict = checkSessionBudget({ ...state, tokens: 300_000 }, { maxTokens: 200_000 });
    expect(verdict.reason).toContain("300000 tokens > 200000");
    expect(verdict.reason).not.toContain("committed");
  });
});
