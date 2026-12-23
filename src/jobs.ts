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
  /** Confinement level from the pi-confinement extension; goes into the wake message. */
  confinementLevel?: string;
  label?: string;
  tokens?: number;
  cost?: number;
  /** When the job started and ended, so the report can name its duration (Q107). */
  startedAt?: number;
  endedAt?: number;
  durationMs?: number;
  /** Set once the digest reached the model, so a job is reported at most once (Q108). */
  reported?: boolean;
  /** Present while the job runs: `agent-result({ cancel: true })` aborts through it (Q77). */
  controller?: AbortController;
  /** The step labels this job owns, so a cancel clears only its widget rows (Q87). */
  labels?: string[];
}

/** Cap on in-memory background jobs to prevent unbounded growth. */
export const MAX_JOBS = 1000;

const jobsMap = new Map<string, BriefJob>();

export function generateJobId(): string {
  return `agent-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Create or overwrite a job (no cancelled-job protection — use `settleJob` for completion paths). */
export function setJob(jobId: string, job: BriefJob): void {
  jobsMap.set(jobId, job);
}

/**
 * Finish a job unless the caller cancelled it (Q77). A cancelled job must not come back
 * as `completed` when its last child finally returns, so every completion path goes
 * through here. Returns `false` if the job was already cancelled (caller should bail out).
 */
export function settleJob(jobId: string, patch: BriefJob): boolean {
  if (jobsMap.get(jobId)?.status === "cancelled") return false;
  jobsMap.set(jobId, patch);
  return true;
}

export function getJob(jobId: string): BriefJob | undefined {
  return jobsMap.get(jobId);
}

export function deleteJob(jobId: string): void {
  jobsMap.delete(jobId);
}

export function getRunningJobs(): [string, BriefJob][] {
  return [...jobsMap.entries()].filter(([, job]) => job.status === "running");
}

export function jobsSize(): number {
  return jobsMap.size;
}

/**
 * The finished jobs whose digest has not reached the model yet, marked reported (Q108).
 * Only `completed` and `failed` jobs wake the session: a cancelled job is one the human
 * stopped (they know), and an `interrupted` job has no digest to hand back (Q72).
 * The id travels with the job because the map key is not part of the value.
 */
export function takeUnreported(): Array<{ jobId: string; job: BriefJob }> {
  const ready: Array<{ jobId: string; job: BriefJob }> = [];
  for (const [jobId, job] of jobsMap.entries()) {
    if (job.reported === true) continue;
    if (job.status !== "completed" && job.status !== "failed") continue;
    job.reported = true;
    ready.push({ jobId, job });
  }
  return ready;
}

export function deleteOldestJob(): void {
  const oldest = jobsMap.keys().next().value;
  if (oldest !== undefined) jobsMap.delete(oldest);
}

/** All jobs as `[jobId, job]` pairs, oldest first (insertion order). */
export function allJobs(): [string, BriefJob][] {
  return [...jobsMap.entries()];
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
    durationMs?: number;
    error?: string;
  }[],
): void {
  for (const record of records) {
    const status = record.status === "running" ? "interrupted" : (record.status as BriefJob["status"]);
    jobsMap.set(record.jobId, {
      status,
      steps: [],
      // A restored job has no digest to hand back, so it must never wake the session (Q108).
      // `agent-result` still reports its metadata and session path (Q72).
      reported: true,
      ...(record.sessionFile === undefined ? {} : { sessionFile: record.sessionFile }),
      ...(record.label === undefined ? {} : { label: record.label }),
      ...(record.tokens === undefined ? {} : { tokens: record.tokens }),
      ...(record.cost === undefined ? {} : { cost: record.cost }),
      ...(record.durationMs === undefined ? {} : { durationMs: record.durationMs }),
      ...(record.error === undefined ? {} : { error: record.error }),
    });
  }
}

export function clearJobs(): void {
  jobsMap.clear();
}
