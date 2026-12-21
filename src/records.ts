/**
 * records.ts — the only module that calls `pi.appendUsage` / `pi.appendEntry`, plus the
 * restore path that reads them back.
 *
 * Both records are durable and neither enters the LLM context. That matters because
 * compaction rewrites `session.state.messages`: anything derived from message sums resets,
 * so the session budget counter has to live in an entry (Q16).
 *
 * `HostUsage` is derived from the declared `UsageRecord` rather than imported from
 * `@earendil-works/pi-ai`, which is a transitive dependency and not ours to import.
 */

import type { UsageRecord } from "@earendil-works/pi-coding-agent";
import { parseBudgetState, serializeBudget, type BudgetState, type UsageLike } from "./budget.ts";

/** The host's `Usage`, reached through a package we actually declare. */
export type HostUsage = UsageRecord["usage"];

export const RUN_RECORD = "agent:record";
export const BUDGET_RECORD = "agent:budget";

/** The per-run record. `at` is passed in, so this module never reads a clock. */
export interface RunRecord {
  label: string;
  status: string;
  tokens: number;
  cost?: number;
  sessionFile?: string;
  at: number;
}

/** The two host calls this module is allowed to make. Narrow, so a test can fake it. */
export interface RecordSink {
  appendUsage(record: UsageRecord): void;
  appendEntry<T = unknown>(customType: string, data?: T): void;
}

/** A session entry, structurally. Avoids depending on the host's whole `SessionEntry` union. */
export interface CustomEntryLike {
  type: string;
  customType?: string;
  data?: unknown;
}

/**
 * Add the child's spend to the parent's totals. This is the differentiator: the official
 * example states in its README that child usage is *not* added to the parent's totals.
 */
export function appendChildUsage(
  sink: RecordSink,
  usage: HostUsage,
  provider: string,
  model: string,
  note?: string,
): void {
  const record: UsageRecord = { kind: "subagent", provider, model, usage };
  if (note !== undefined) record.note = note;
  sink.appendUsage(record);
}

/**
 * Append one child's display block (Q80). `data` is shaped by the caller (`index.ts`
 * builds it from `stepEntry(outcome)`), so this module stays free of the UI types in
 * `ui.ts` — `records.ts` only owns the host call. The entry renders as its own block and
 * never enters the LLM context; the digest is already in the tool result.
 */
export function appendStepEntry(sink: RecordSink, data: unknown): void {
  sink.appendEntry("agent-step", data);
}

export function appendBudget(sink: RecordSink, state: BudgetState): void {
  sink.appendEntry(BUDGET_RECORD, serializeBudget(state));
}

/**
 * Recover the session budget from the branch. The last budget entry wins; a branch with
 * none starts at zero.
 *
 * A malformed entry is an error, not a silent reset: starting at zero would hand back a
 * budget the session already spent, which is a bypass of the whole feature.
 */
export function restoreBudget(
  entries: readonly CustomEntryLike[],
): { state: BudgetState } | { error: string } {
  let last: unknown;
  let found = false;
  for (const entry of entries) {
    if (entry.type === "custom" && entry.customType === BUDGET_RECORD) {
      last = entry.data;
      found = true;
    }
  }
  if (!found) return { state: { tokens: 0, cost: 0, costBasis: "billed", turns: 0, overSinceTurn: undefined } };
  return parseBudgetState(last);
}

/** Re-exported so callers do not have to reach into `budget.ts` for the accumulator type. */
export type { BudgetState, UsageLike };

export const JOB_RECORD = "agent:job";

export type JobStatus = "running" | "completed" | "failed" | "interrupted" | "cancelled";

/**
 * A background job's durable trace (Q72). Deliberately metadata only: the digest can reach
 * 50 KB (DEFAULT_MAX_BYTES), and the child's own session file already holds the full
 * conversation, so `sessionFile` is the recovery path rather than a copy of the text.
 */
export interface JobRecord {
  jobId: string;
  status: JobStatus;
  label?: string;
  tokens?: number;
  cost?: number;
  /** Wall-clock time the job took, so a restored job can still report it (Q107). */
  durationMs?: number;
  sessionFile?: string;
  error?: string;
  at: number;
}

const JOB_STATUSES: readonly JobStatus[] = ["running", "completed", "failed", "interrupted", "cancelled"];

export function appendJob(sink: RecordSink, record: JobRecord): void {
  sink.appendEntry(JOB_RECORD, record);
}

export function readJobRecords(entries: readonly CustomEntryLike[]): JobRecord[] {
  const records: JobRecord[] = [];
  for (const entry of entries) {
    if (entry.type !== "custom" || entry.customType !== JOB_RECORD) continue;
    const data = entry.data;
    if (typeof data !== "object" || data === null) continue;
    const record = data as Partial<JobRecord>;
    if (typeof record.jobId !== "string") continue;
    if (typeof record.status !== "string") continue;
    if (!JOB_STATUSES.includes(record.status as JobStatus)) continue;
    records.push({
      jobId: record.jobId,
      status: record.status as JobStatus,
      at: typeof record.at === "number" ? record.at : 0,
      ...(typeof record.label === "string" ? { label: record.label } : {}),
      ...(typeof record.tokens === "number" ? { tokens: record.tokens } : {}),
      ...(typeof record.cost === "number" ? { cost: record.cost } : {}),
      ...(typeof record.durationMs === "number" ? { durationMs: record.durationMs } : {}),
      ...(typeof record.sessionFile === "string" ? { sessionFile: record.sessionFile } : {}),
      ...(typeof record.error === "string" ? { error: record.error } : {}),
    });
  }
  return records;
}

/**
 * The last record per job. A job recorded as `running` means the parent died mid-run: it is
 * reported as `interrupted`, never as still running, because nothing will ever finish it.
 */
export function restoreJobs(records: readonly JobRecord[]): JobRecord[] {
  const byId = new Map<string, JobRecord>();
  for (const record of records) byId.set(record.jobId, record);
  return [...byId.values()].map((record) =>
    record.status === "running" ? { ...record, status: "interrupted" as const } : record,
  );
}
