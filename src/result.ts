/**
 * result.ts — truncation, the envelope, and `outputSchema`. Pure formatting; it never
 * dispatches and never touches a process.
 *
 * The envelope is one line, positional and stable, so a human reading a transcript and a
 * codemode script reading `structuredContent` see the same facts:
 *
 *   [scout ok tokens=12400/150000 cost=$0.0123 ctx=8% session=/path/to.jsonl]
 *
 * `cost=unavailable` is a first-class value, not a blank: a provider that reports no cost
 * must not look like a provider that reported zero (Q33).
 */

import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateHead } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { UNLIMITED, ceilingOrNull, formatCost, formatTokens, type UsageTotals } from "./budget.ts";

export type BriefStatus = "ok" | "timeout" | "aborted" | "error";

export const BRIEF_STATUSES: readonly BriefStatus[] = [
  "ok",
  "timeout",
  "aborted",
  "error",
];

export interface BriefOutcome {
  label: string;
  status: BriefStatus;
  /** Wall-clock time this child took, in milliseconds (Q107). Absent when it never ran. */
  durationMs?: number;
  tokens: number;
  /** The effective ceiling, or `Infinity` when the run was unlimited (Q84). */
  maxTokens: number;
  /** `undefined` when the provider reported no usable cost. */
  cost: number | undefined;
  /** 0-100, or `undefined` when the host reported no context usage. */
  contextPercent: number | undefined;
  sessionFile: string | undefined;
  /** Confinement level from the pi-confinement extension; goes into the wake message. */
  confinementLevel?: string;
  /** Session tokens left after this run, or `undefined` when the ceiling is unknown. */
  sessionRemaining?: number;
  /** Set when the budget, not the agent, ended the run (Q80). */
  budgetReason?: string;
  /** Set when the caller aborted the run (T6). */
  stopReason?: string;
  /** The child's accumulated usage, so the parent can record it with `appendUsage` (Q85). */
  usage?: UsageTotals;
  text: string;
  /** Where the token ceiling came from: `call`, `session`, `agent`, or `none` (unlimited). */
  budgetSource?: "call" | "session" | "agent" | "none";
}

/** The `structuredContent` shape. `null` rather than `undefined`, because it must be JSON. */
export interface BriefStructured {
  label: string;
  status: BriefStatus;
  /** Wall-clock time this child took, in milliseconds; `null` when it never ran (Q107). */
  durationMs?: number | null;
  tokens: number;
  /** The effective ceiling, or `null` when the run was unlimited (Q84). */
  maxTokens: number | null;
  cost: number | null;
  contextPercent: number | null;
  sessionFile: string | null;
  /** Isolation level from the sandbox wrap; goes into the wake message. */
  confinementLevel: string | null;
  /** Session tokens left after this run; `null` when the ceiling is unknown (Q71). */
  sessionRemaining: number | null;
  truncated: boolean;
  /** Present for `tasks[]` and `chain[]`: every step's envelope, in input order (Q64). */
  steps?: BriefStructured[];
  /** Tokens spent above `maxTokens`; 0 when the ceiling held (Q80). */
  over?: number;
  /** Why the budget ended the run; `null` when it did not (Q80). */
  budgetReason?: string | null;
  /** Why the caller stopped the run; `null` when it did not (T6). */
  stopReason?: string | null;
  /** Where the token ceiling came from: `call`, `session`, `agent`, or `none` (unlimited). */
  budgetSource?: "call" | "session" | "agent" | "none";
}

/**
 * The tool result's `details` carries this: the structured envelope plus the optional
 * rendered `text` and `stderr`. It lives in `result.ts` (not `ui.ts`) so the job store
 * in `jobs.ts` can reference it without importing the renderer (no reverse calls).
 */
export interface BriefDetails extends BriefStructured {
  text?: string;
  stderr?: string;
}

/**
 * Declared on the tool so a codemode script can branch on `status` without parsing the
 * envelope (Q29). `steps` carries every step for `tasks[]` and `chain[]` (Q64).
 */
const stepFields = {
  label: Type.String(),
  status: Type.Union(BRIEF_STATUSES.map((status) => Type.Literal(status))),
  durationMs: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
  tokens: Type.Number(),
  maxTokens: Type.Union([Type.Number(), Type.Null()]),
  cost: Type.Union([Type.Number(), Type.Null()]),
  contextPercent: Type.Union([Type.Number(), Type.Null()]),
  sessionFile: Type.Union([Type.String(), Type.Null()]),
  confinementLevel: Type.Union([Type.String(), Type.Null()]),
  sessionRemaining: Type.Union([Type.Number(), Type.Null()]),
  truncated: Type.Boolean(),
  over: Type.Optional(Type.Number()),
  budgetReason: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  stopReason: Type.Optional(Type.Union([Type.String(), Type.Null()])),
};

const agentStepSchema = Type.Object(stepFields);

export const agentOutputSchema = Type.Object({
  ...stepFields,
  steps: Type.Optional(Type.Array(agentStepSchema)),
});

/** The lifecycle statuses a background job can report. */
export const JOB_STATUSES = [
  "running",
  "completed",
  "failed",
  "interrupted",
  "cancelled",
] as const;

export type JobStatus = (typeof JOB_STATUSES)[number];

/**
 * The shape of a job-status reply: `agent(background: true)` and every non-completed
 * `agent-result` path. Kept separate from `agentOutputSchema` because those replies carry
 * a `jobId` and a lifecycle status, not a step envelope.
 */
export const jobStatusSchema = Type.Object({
  jobId: Type.String(),
  status: Type.Union(JOB_STATUSES.map((status) => Type.Literal(status))),
  error: Type.Optional(Type.String()),
  sessionFile: Type.Optional(Type.Union([Type.String(), Type.Null()])),
});

/** The `agent` and `agent-result` tools return either a step envelope or a job status. */
export const agentToolOutputSchema = Type.Union([agentOutputSchema, jobStatusSchema]);

export interface FormatOptions {
  maxLines?: number;
  maxBytes?: number;
}

export interface FormattedResult {
  content: string;
  truncated: boolean;
  structuredContent: BriefStructured;
}

/**
 * A human duration: `12s`, `1m05s`, `1h02m`. Rounded to the nearest second, never negative.
 * The envelope prints it as `dur=12s`, so a reader can tell a fast run from a stalled one
 * without a second call (Q107).
 */
export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}

/** One line, positional, stable. Every field is labelled so a missing one is visible. */
export function envelopeLine(outcome: BriefOutcome): string {
  const context =
    typeof outcome.contextPercent === "number" && Number.isFinite(outcome.contextPercent)
      ? `ctx=${Math.round(outcome.contextPercent)}%`
      : "ctx=?";
  const session = outcome.sessionFile === undefined ? "session=none" : `session=${outcome.sessionFile}`;
  // `left=` is the session headroom after this run, so the model can decide whether to
  // start more work without a second call (Q71). Omitted when the ceiling is unknown.
  const left = outcome.sessionRemaining === undefined ? "" : ` left=${outcome.sessionRemaining}`;
  // The grace turn can push a run past its ceiling (Q34). Printing the overshoot makes the
  // soft limit visible instead of looking like a ceiling that was ignored (Q80).
  const over =
    outcome.maxTokens !== UNLIMITED && outcome.tokens > outcome.maxTokens
      ? ` over=+${outcome.tokens - outcome.maxTokens}`
      : "";
  const tokens =
    typeof outcome.tokens === "number" && Number.isFinite(outcome.tokens) ? outcome.tokens : 0;
  const maxTokens =
    typeof outcome.maxTokens === "number" && Number.isFinite(outcome.maxTokens)
      ? outcome.maxTokens
      : UNLIMITED;
  // Elapsed time sits right after the status, so the first two fields answer "who, and how
  // long" before the token arithmetic (Q107).
  const duration = outcome.durationMs === undefined ? "" : ` dur=${formatDuration(outcome.durationMs)}`;
  return `[${outcome.label ?? "?"} ${outcome.status ?? "?"}${duration} ${formatTokens(tokens, maxTokens)}${over}${left} cost=${formatCost(outcome.cost)} ${context} ${session}]`;
}

/**
 * The second line: why the budget ended the run. Absent when the agent ended it (Q80).
 * Kept off the envelope line so the positional first line stays stable for parsers.
 */
export function budgetLine(outcome: BriefOutcome): string | undefined {
  return outcome.budgetReason === undefined ? undefined : `[budget] ${outcome.budgetReason}`;
}

/** The second line: why the caller stopped the run. Absent when the agent ended it (T6). */
export function stopReasonLine(outcome: BriefOutcome): string | undefined {
  return outcome.stopReason === undefined ? undefined : `[aborted] ${outcome.stopReason}`;
}

/**
 * Envelope plus truncated body. The truncation notice names the original size, so a reader
 * can tell "this is all of it" from "this is the first 50 KB".
 */
export function formatResult(outcome: BriefOutcome, options: FormatOptions = {}): FormattedResult {
  const limit = {
    maxLines: options.maxLines ?? DEFAULT_MAX_LINES,
    maxBytes: options.maxBytes ?? DEFAULT_MAX_BYTES,
  };
  const body = truncateHead(outcome.text, limit);
  const budget = budgetLine(outcome);
  const stop = stopReasonLine(outcome);
  const parts = [envelopeLine(outcome)];
  if (budget !== undefined) parts.push(budget);
  if (stop !== undefined) parts.push(stop);
  const header = parts.join("\n");
  const content = body.truncated
    ? `${header}\n${body.content}\n[truncated: ${body.totalLines} lines, ${body.totalBytes} bytes total]`
    : `${header}\n${body.content}`;

  return {
    content,
    truncated: body.truncated,
    structuredContent: {
      label: outcome.label,
      status: outcome.status,
      durationMs: outcome.durationMs ?? null,
      tokens: outcome.tokens,
      maxTokens: ceilingOrNull(outcome.maxTokens),
      cost: outcome.cost ?? null,
      contextPercent:
      typeof outcome.contextPercent === "number" && Number.isFinite(outcome.contextPercent)
        ? outcome.contextPercent
        : null,
      sessionFile: outcome.sessionFile ?? null,
      confinementLevel: outcome.confinementLevel ?? null,
      sessionRemaining: outcome.sessionRemaining ?? null,
      truncated: body.truncated,
      over:
        outcome.maxTokens === UNLIMITED ? 0 : Math.max(0, outcome.tokens - outcome.maxTokens),
      budgetReason: outcome.budgetReason ?? null,
      stopReason: outcome.stopReason ?? null,
      budgetSource: outcome.budgetSource ?? "none",
    },
  };
}
