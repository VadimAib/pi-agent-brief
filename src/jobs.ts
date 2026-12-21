/**
 * jobs.ts — background job store.
 *
 * Pure state management for background `agent` jobs: the in-memory `jobs` map,
 * job lifecycle (start / settle / cancel / delete / restore), and id generation.
 * No host API calls — persistence (`appendJob`, `restoreJobs`) is performed by the
 * caller (`src/index.ts`) through `src/records.ts`. No UI access — widget clearing
 * is done by the caller through `src/live.ts`.
 *
 * Extracted from `src/index.ts` per Q104 to reduce change amplification: `index.ts`
 * previously owned jobs, widget, lifecycle, and registration all at once (~986 LOC).
 */

import type { BriefOutcome } from "./result.ts";
import type { BriefDetails } from "./result.ts";

/** One background job's mutable state. */
export interface BriefJob {
  status: "running" | "completed" | "failed" | "interrupted" | "cancelled";
  /** The formatted envelope + digest, so `agent-result` returns what a foreground call returns. */
  result?: BriefDetails;
  /** The rendered text block for `agent-result` content. */
  content?: string;
  error?: string;
  steps: BriefOutcome[];
  /** Present on a job restored from the branch: the digest is not retained (Q72). */
  sessionFile?: string;
  label?: string;
  tokens?: number;
  cost?: number;
  /** Present while the job runs: `agent-result({ cancel: true })` aborts through it (Q77). */
  controller?: AbortController;
  /** The step labels this job owns, so a cancel clears only its widget rows (Q87). */
  labels?: string[];
}

/** Cap on in-memory background jobs to prevent unbounded growth. */
export const MAX_JOBS = 1000;

const jobs = new Map<string, BriefJob>();

export function generateJobId(): string {
  return `agent-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Create or overwrite a job (no cancelled-job protection — use `settleJob` for completion paths). */
export function setJob(jobId: string, job: BriefJob): void {
  jobs.set(jobId, job);
}

/**
 * Finish a job unless the caller cancelled it (Q77). A cancelled job must not come back
 * as `completed` when its last child finally returns, so every completion path goes
 * through here. Returns `false` if the job was already cancelled (caller should bail out).
 */
export function settleJob(jobId: string, patch: BriefJob): boolean {
  if (jobs.get(jobId)?.status === "cancelled") return false;
  jobs.set(jobId, patch);
  return true;
}

export function getJob(jobId: string): BriefJob | undefined {
  return jobs.get(jobId);
}

export function deleteJob(jobId: string): void {
  jobs.delete(jobId);
}

export function getRunningJobs(): [string, BriefJob][] {
  return [...jobs.entries()].filter(([, job]) => job.status === "running");
}

export function jobsSize(): number {
  return jobs.size;
}

export function deleteOldestJob(): void {
  const oldest = jobs.keys().next().value;
  if (oldest !== undefined) jobs.delete(oldest);
}

/**
 * Restore background jobs from the branch (Q72). A job recorded as `running` was cut off
 * by the restart and is reported as `interrupted`, never as still running — nothing will
 * ever finish it.
 */
export function restoreJobs(
  records: readonly {
    jobId: string;
    status: string;
    sessionFile?: string;
    label?: string;
    tokens?: number;
    cost?: number;
    error?: string;
  }[],
): void {
  for (const record of records) {
    const status = record.status === "running" ? "interrupted" : (record.status as BriefJob["status"]);
    jobs.set(record.jobId, {
      status,
      steps: [],
      ...(record.sessionFile === undefined ? {} : { sessionFile: record.sessionFile }),
      ...(record.label === undefined ? {} : { label: record.label }),
      ...(record.tokens === undefined ? {} : { tokens: record.tokens }),
      ...(record.cost === undefined ? {} : { cost: record.cost }),
      ...(record.error === undefined ? {} : { error: record.error }),
    });
  }
}

export function clearJobs(): void {
  jobs.clear();
}
