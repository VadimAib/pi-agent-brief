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
import { formatCost } from "./budget.ts";

export type BriefStatus = "ok" | "timeout" | "aborted" | "denied" | "error" | "refused";

export const BRIEF_STATUSES: readonly BriefStatus[] = [
  "ok",
  "timeout",
  "aborted",
  "denied",
  "error",
  "refused",
];

export interface BriefOutcome {
  label: string;
  status: BriefStatus;
  tokens: number;
  maxTokens: number;
  /** `undefined` when the provider reported no usable cost. */
  cost: number | undefined;
  /** 0-100, or `undefined` when the host reported no context usage. */
  contextPercent: number | undefined;
  sessionFile: string | undefined;
  /** Session tokens left after this run, or `undefined` when the ceiling is unknown. */
  sessionRemaining?: number;
  text: string;
}

/** The `structuredContent` shape. `null` rather than `undefined`, because it must be JSON. */
export interface BriefStructured {
  label: string;
  status: BriefStatus;
  tokens: number;
  maxTokens: number;
  cost: number | null;
  contextPercent: number | null;
  sessionFile: string | null;
  /** Session tokens left after this run; `null` when the ceiling is unknown (Q71). */
  sessionRemaining: number | null;
  truncated: boolean;
  /** Present for `tasks[]` and `chain[]`: every step's envelope, in input order (Q64). */
  steps?: BriefStructured[];
}

/**
 * Declared on the tool so a codemode script can branch on `status` without parsing the
 * envelope (Q29). `steps` carries every step for `tasks[]` and `chain[]` (Q64).
 */
const stepFields = {
  label: Type.String(),
  status: Type.Union(BRIEF_STATUSES.map((status) => Type.Literal(status))),
  tokens: Type.Number(),
  maxTokens: Type.Number(),
  cost: Type.Union([Type.Number(), Type.Null()]),
  contextPercent: Type.Union([Type.Number(), Type.Null()]),
  sessionFile: Type.Union([Type.String(), Type.Null()]),
  sessionRemaining: Type.Union([Type.Number(), Type.Null()]),
  truncated: Type.Boolean(),
};

const briefStepSchema = Type.Object(stepFields);

export const briefOutputSchema = Type.Object({
  ...stepFields,
  steps: Type.Optional(Type.Array(briefStepSchema)),
});

export interface FormatOptions {
  maxLines?: number;
  maxBytes?: number;
}

export interface FormattedResult {
  content: string;
  truncated: boolean;
  structuredContent: BriefStructured;
}

/** One line, positional, stable. Every field is labelled so a missing one is visible. */
export function envelopeLine(outcome: BriefOutcome): string {
  const context =
    outcome.contextPercent === undefined ? "ctx=?" : `ctx=${Math.round(outcome.contextPercent)}%`;
  const session = outcome.sessionFile === undefined ? "session=none" : `session=${outcome.sessionFile}`;
  // `left=` is the session headroom after this run, so the model can decide whether to
  // start more work without a second call (Q71). Omitted when the ceiling is unknown.
  const left = outcome.sessionRemaining === undefined ? "" : ` left=${outcome.sessionRemaining}`;
  return `[${outcome.label} ${outcome.status} tokens=${outcome.tokens}/${outcome.maxTokens}${left} cost=${formatCost(outcome.cost)} ${context} ${session}]`;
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
  const header = envelopeLine(outcome);
  const content = body.truncated
    ? `${header}\n${body.content}\n[truncated: ${body.totalLines} lines, ${body.totalBytes} bytes total]`
    : `${header}\n${body.content}`;

  return {
    content,
    truncated: body.truncated,
    structuredContent: {
      label: outcome.label,
      status: outcome.status,
      tokens: outcome.tokens,
      maxTokens: outcome.maxTokens,
      cost: outcome.cost ?? null,
      contextPercent: outcome.contextPercent ?? null,
      sessionFile: outcome.sessionFile ?? null,
      sessionRemaining: outcome.sessionRemaining ?? null,
      truncated: body.truncated,
    },
  };
}
