/**
 * budget.ts — pure arithmetic over accumulated usage.
 *
 * No process, no clock, no I/O, and no host import: every function takes a value and
 * returns a value, so the ceiling can be tested without spawning anything. `runner.ts`
 * feeds it `message_end` usage; `records.ts` persists the state it returns.
 *
 * Model (`README.md` "Budget model"):
 *
 *   - **There is no default ceiling.** A run is bounded by what the caller sets, by the
 *     model's context window, and by the caller's abort. `maxTokens`/`maxCostUsd` are
 *     opt-in; `Infinity` is the internal spelling of "no ceiling" (Q84).
 *   - Tokens are enforced when a ceiling is set. USD is enforced only when a ceiling is set
 *     *and* the cost is known (Q33: `cost.total` can be zero, which makes a USD ceiling
 *     fictional).
 *   - Three levels, precedence call > agent `.md` > global constant (Q35).
 *   - The ceiling is inclusive: `tokens > maxTokens` fires, `tokens === maxTokens` does not.
 *   - One ceiling, one grace turn. The turn that crosses it returns `wrap-up`; the next
 *     turn that is still over returns `abort` (Q34). The overshoot is a documented
 *     guarantee boundary, not a bug.
 *   - A session that is already over its ceiling refuses to start, naming the figure and
 *     the flag (Q37: no override parameter, or the model raises its own ceiling).
 *
 * Two failure modes are closed here because both would silently disable a ceiling:
 * a non-finite count (`NaN > maxTokens` is `false`) is clamped to 0, and a cost that
 * cannot be computed makes the accumulated cost `undefined` rather than a partial sum.
 */

/** Structurally compatible with the host's `Usage`, so `message_end` can be passed as-is. */
export interface UsageLike {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens?: number;
  cost?: {
    total?: number;
    /** True when `total` is billed by the provider, false or absent when it is an estimate. */
    totalFromProvider?: boolean;
  };
}

/**
 * Where the accumulated cost figure comes from. A ceiling enforced on a catalog estimate
 * is a weaker guarantee than one enforced on a billed figure, so the report says which.
 */
export type CostBasis = "billed" | "estimated" | "unavailable";

export interface BudgetScope {
  maxTokens: number;
  maxCostUsd?: number;
}

export const DEFAULT_CALL_MAX_TOKENS = Number.POSITIVE_INFINITY;
export const DEFAULT_SESSION_MAX_TOKENS = Number.POSITIVE_INFINITY;

/**
 * The internal spelling of "no ceiling". `Infinity` is a number, so every comparison and
 * `Math.min` in this module keeps working without a second code path (Q84). It never
 * reaches JSON: `formatResult` and the display entries convert it to `null`.
 */
export const UNLIMITED = Number.POSITIVE_INFINITY;

/**
 * The measured fixed cost of one child: prompt, tool declarations and the first turn
 * (`.dev/ARCHITECTURE.md`, "Token budget": 1 900-2 500). Used as the preflight floor: below
 * it a step cannot produce a coherent result, so it is refused instead of started (Q70).
 */
export const CHILD_FIXED_COST_TOKENS = 2_500;

/** Named in the refusal message, so the model can tell the user what to raise. */
export const MAX_TOKENS_FLAG = "brief-max-tokens";
export const MAX_COST_FLAG = "brief-max-cost-usd";

export const DEFAULT_CALL_BUDGET: BudgetScope = { maxTokens: DEFAULT_CALL_MAX_TOKENS };
export const DEFAULT_SESSION_BUDGET: BudgetScope = { maxTokens: DEFAULT_SESSION_MAX_TOKENS };

export interface BudgetState {
  tokens: number;
  /** Accumulated USD, or `undefined` once any turn had no usable cost. */
  cost: number | undefined;
  costBasis: CostBasis;
  turns: number;
  /** Turn index at which the ceiling was first crossed, if it ever was. */
  overSinceTurn: number | undefined;
}

export interface TurnResult {
  state: BudgetState;
  verdict: "ok" | "wrap-up" | "abort";
  /** Exact figures and which ceiling decided. Absent when the verdict is `ok`. */
  reason?: string;
}

export interface SessionVerdict {
  allowed: boolean;
  reason?: string;
}

/** The persisted shape. `undefined` is not JSON, so an unknown cost is an absent key. */
export interface BudgetRecord {
  tokens: number;
  turns: number;
  costBasis: CostBasis;
  cost?: number;
  overSinceTurn?: number;
}

export function emptyBudget(): BudgetState {
  return { tokens: 0, cost: 0, costBasis: "billed", turns: 0, overSinceTurn: undefined };
}

/**
 * A non-finite or negative count becomes 0. `NaN > maxTokens` is `false`, so letting a
 * `NaN` through would disable the ceiling without a word.
 */
function count(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * The host's `totalTokens` when it is usable, otherwise the sum of the four components.
 * `reasoning` and `imageOutput` are subsets of `output`, and `cacheWrite1h` a subset of
 * `cacheWrite`, so summing the four never double-counts.
 */
export function usageTokens(usage: UsageLike): number {
  const reported = usage.totalTokens;
  if (typeof reported === "number" && Number.isFinite(reported) && reported >= 0) return reported;
  return count(usage.input) + count(usage.output) + count(usage.cacheRead) + count(usage.cacheWrite);
}

function usageCost(usage: UsageLike): { total: number; billed: boolean } | undefined {
  const total = usage.cost?.total;
  if (typeof total !== "number" || !Number.isFinite(total) || total < 0) return undefined;
  return { total, billed: usage.cost?.totalFromProvider === true };
}

/**
 * The host's `Usage`, structurally. `cost` carries the per-component breakdown the host
 * reports; `addUsage` sums it so the parent can record the child's spend with
 * `pi.appendUsage` (Q85). The optional `reasoning`/`imageOutput`/`cacheWrite1h` fields are
 * subsets and are not needed for a total, so they are not modelled here.
 */
export interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cost: {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    total: number;
    totalFromProvider?: boolean;
  };
}

/** A missing cost object or component counts as 0, so a provider that reports only a total still sums. */
function costOf(usage: UsageTotals): UsageTotals["cost"] {
  const cost = usage.cost ?? ({} as UsageTotals["cost"]);
  return {
    input: count(cost.input),
    output: count(cost.output),
    cacheRead: count(cost.cacheRead),
    cacheWrite: count(cost.cacheWrite),
    total: count(cost.total),
    ...(cost.totalFromProvider === undefined ? {} : { totalFromProvider: cost.totalFromProvider }),
  };
}

/**
 * Sum two usage records. A total stays billed only when both turns are billed; one estimate
 * makes the sum an estimate, which is the honest basis for a USD figure (Q44).
 */
export function addUsage(a: UsageTotals | undefined, b: UsageTotals): UsageTotals {
  if (a === undefined) return b;
  const left = costOf(a);
  const right = costOf(b);
  const billed = left.totalFromProvider === true && right.totalFromProvider === true;
  return {
    input: count(a.input) + count(b.input),
    output: count(a.output) + count(b.output),
    cacheRead: count(a.cacheRead) + count(b.cacheRead),
    cacheWrite: count(a.cacheWrite) + count(b.cacheWrite),
    totalTokens: count(a.totalTokens) + count(b.totalTokens),
    cost: {
      input: left.input + right.input,
      output: left.output + right.output,
      cacheRead: left.cacheRead + right.cacheRead,
      cacheWrite: left.cacheWrite + right.cacheWrite,
      total: left.total + right.total,
      ...(billed ? { totalFromProvider: true } : {}),
    },
  };
}

/**
 * Resolve one scope from its layers. Precedence is per field, so a call that sets only
 * `maxTokens` still inherits the agent's `maxCostUsd`.
 */
export function resolveBudget(
  global: BudgetScope,
  agent?: Partial<BudgetScope>,
  call?: Partial<BudgetScope>,
): BudgetScope {
  const maxTokens = call?.maxTokens ?? agent?.maxTokens ?? global.maxTokens;
  const maxCostUsd = call?.maxCostUsd ?? agent?.maxCostUsd ?? global.maxCostUsd;
  return maxCostUsd === undefined ? { maxTokens } : { maxTokens, maxCostUsd };
}

/** `tokens=12400` when unlimited, `tokens=12400/150000` when a ceiling is set (Q84). */
export function formatTokens(tokens: number, maxTokens: number): string {
  return maxTokens === UNLIMITED ? `tokens=${tokens}` : `tokens=${tokens}/${maxTokens}`;
}

/** JSON-safe ceiling: `null` when unlimited, because `Infinity` is not JSON (Q84). */
export function ceilingOrNull(maxTokens: number): number | null {
  return maxTokens === UNLIMITED ? null : maxTokens;
}

/** `$0.0123`, or `unavailable` when the provider gave no usable figure. */
export function formatCost(cost: number | undefined): string {
  return cost === undefined ? "unavailable" : `$${cost.toFixed(4)}`;
}

/**
 * Fold one turn's usage into the state and decide what the runner should do next.
 *
 * `wrap-up` on the crossing turn, `abort` on the next one that is still over. The runner
 * sends the wrap-up instruction at a turn boundary and calls `abort()` — which is
 * graceful — one turn later.
 */
export function recordUsage(
  state: BudgetState,
  usage: UsageLike,
  limits: BudgetScope,
): TurnResult {
  const thisTurn = usageTokens(usage);
  const tokens = state.tokens + thisTurn;
  const turnCost = usageCost(usage);

  let cost = state.cost;
  let costBasis = state.costBasis;
  if (costBasis === "unavailable" || turnCost === undefined) {
    cost = undefined;
    costBasis = "unavailable";
  } else {
    cost = (cost ?? 0) + turnCost.total;
    costBasis = costBasis === "billed" && turnCost.billed ? "billed" : "estimated";
  }

  const turns = state.turns + 1;
  const overTokens = tokens > limits.maxTokens;
  const overCost =
    limits.maxCostUsd !== undefined && cost !== undefined && cost > limits.maxCostUsd;
  const over = overTokens || overCost;
  const overSinceTurn = over ? (state.overSinceTurn ?? turns) : undefined;
  const next: BudgetState = { tokens, cost, costBasis, turns, overSinceTurn };

  // No ceiling at all: nothing to enforce (Q84).
  if (limits.maxTokens === UNLIMITED && limits.maxCostUsd === undefined) {
    return { state: next, verdict: "ok" };
  }

  // Predictive wrap-up: fire one turn early so the child gets a summary turn.
  // `tokens + 1.2 * thisTurn >= maxTokens` means this turn is likely the last
  // one that can complete before the ceiling is crossed (M4). Only fires when
  // still strictly under the ceiling: `tokens === maxTokens` is inclusive, ok.
  if (
    tokens < limits.maxTokens &&
    limits.maxTokens !== UNLIMITED &&
    tokens + Math.floor(1.2 * thisTurn) >= limits.maxTokens
  ) {
    return {
      state: next,
      verdict: "wrap-up",
      reason: `tokens ${tokens} + ${Math.floor(1.2 * thisTurn)} predicted >= maxTokens ${limits.maxTokens}; wrapping up at the next turn boundary`,
    };
  }

  if (!over) return { state: next, verdict: "ok" };

  const exceeded: string[] = [];
  if (overTokens) exceeded.push(`tokens ${tokens} > maxTokens ${limits.maxTokens}`);
  if (overCost) exceeded.push(`cost ${formatCost(cost)} > maxCostUsd ${formatCost(limits.maxCostUsd)}`);
  const figures = exceeded.join(", ");

  // Hard abort at 100%: no grace turn. The predictive wrap-up already gave the
  // child a summary turn (M4).
  return { state: next, verdict: "abort", reason: `${figures}; hard abort at the ceiling` };
}

/**
 * Refuse to start when the session is already over its ceiling. Called before a child is
 * spawned, so a session that has spent its budget cannot spend more.
 *
 * `reserved` is the tokens committed to steps that are already running but have not
 * reported usage yet: the ceiling is checked against spent + reserved, because a concurrent
 * step's spend arrives only on `message_end` (Q70).
 */
export function checkSessionBudget(
  state: BudgetState,
  limits: BudgetScope,
  reserved = 0,
): SessionVerdict {
  const committed = state.tokens + reserved;
  const overTokens = committed > limits.maxTokens;
  const overCost =
    limits.maxCostUsd !== undefined && state.cost !== undefined && state.cost > limits.maxCostUsd;
  if (!overTokens && !overCost) return { allowed: true };

  const parts: string[] = [];
  if (overTokens) {
    parts.push(
      reserved === 0
        ? `${state.tokens} tokens > ${limits.maxTokens} (${MAX_TOKENS_FLAG})`
        : `${committed} tokens committed (${state.tokens} spent + ${reserved} reserved) > ${limits.maxTokens} (${MAX_TOKENS_FLAG})`,
    );
  }
  if (overCost) {
    parts.push(`${formatCost(state.cost)} > ${formatCost(limits.maxCostUsd)} (${MAX_COST_FLAG})`);
  }
  return { allowed: false, reason: `session budget exhausted: ${parts.join(", ")}; refusing to start` };
}

/**
 * A USD ceiling that cannot be enforced, because the provider reported no cost. The
 * report states it rather than skipping the ceiling silently (Q33).
 */
export function unenforcedCostCeiling(state: BudgetState, limits: BudgetScope): string | undefined {
  if (limits.maxCostUsd === undefined || state.cost !== undefined) return undefined;
  return `maxCostUsd ${formatCost(limits.maxCostUsd)} not enforced: cost=unavailable`;
}

export function serializeBudget(state: BudgetState): BudgetRecord {
  const record: BudgetRecord = {
    tokens: state.tokens,
    turns: state.turns,
    costBasis: state.costBasis,
  };
  if (state.cost !== undefined) record.cost = state.cost;
  if (state.overSinceTurn !== undefined) record.overSinceTurn = state.overSinceTurn;
  return record;
}

function nonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

/**
 * Validate a restored record. Returns a reason instead of `undefined` on failure: a
 * corrupt record means the session spend is unknown, and silently starting at zero would
 * reset the budget, which is a bypass. The caller decides, and the safe answer is to refuse.
 */
export function parseBudgetState(value: unknown): { state: BudgetState } | { error: string } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { error: "budget record must be an object" };
  }
  const record = value as Record<string, unknown>;

  const tokens = nonNegative(record.tokens);
  if (tokens === undefined) return { error: `budget record "tokens" must be a non-negative number` };

  const turns = nonNegative(record.turns);
  if (turns === undefined || !Number.isInteger(turns)) {
    return { error: `budget record "turns" must be a non-negative integer` };
  }

  const basis = record.costBasis;
  if (basis !== "billed" && basis !== "estimated" && basis !== "unavailable") {
    return { error: `budget record "costBasis" must be "billed", "estimated" or "unavailable"` };
  }

  let cost: number | undefined;
  if (basis !== "unavailable") {
    cost = nonNegative(record.cost);
    if (cost === undefined) return { error: `budget record "cost" must be a non-negative number` };
  }

  let overSinceTurn: number | undefined;
  if (record.overSinceTurn !== undefined && record.overSinceTurn !== null) {
    const parsed = nonNegative(record.overSinceTurn);
    if (parsed === undefined || !Number.isInteger(parsed)) {
      return { error: `budget record "overSinceTurn" must be a non-negative integer` };
    }
    overSinceTurn = parsed;
  }

  return { state: { tokens, cost, costBasis: basis, turns, overSinceTurn } };
}
