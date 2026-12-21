/**
 * agent-result-tool.ts — the `agent-result` tool's execution body, extracted from
 * `index.ts` (Q104/Q111). It reads the job store and returns a digest or a status; it
 * never dispatches work.
 */

import type { AgentToolResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { deleteJob, getJob } from "./jobs.ts";
import { clearStepWidget, deleteActiveJob } from "./live.ts";
import { appendJob } from "./records.ts";
import type { BriefDetails } from "./result.ts";

type StructuredContent = NonNullable<AgentToolResult<BriefDetails>["structuredContent"]>;

/** The one piece of session state this tool needs. */
export interface AgentResultRuntime {
  pi: ExtensionAPI;
}

export async function executeAgentResultTool(
  runtime: AgentResultRuntime,
  params: { jobId?: unknown; cancel?: unknown } | undefined,
): Promise<AgentToolResult<BriefDetails | Record<string, never>>> {
  const jobId = typeof params?.jobId === "string" ? params.jobId : undefined;
  if (jobId === undefined) {
    return {
      content: [{ type: "text", text: "agent-result: a jobId is required" }],
      details: {},
      isError: true,
    };
  }

  const job = getJob(jobId);
  if (job === undefined) {
    return {
      content: [{ type: "text", text: `agent-result: unknown job "${jobId}"` }],
      details: {},
      isError: true,
    };
  }

  // Cancel first: a job with no wall-clock ceiling otherwise runs until the budget stops
  // it, and a background job is not tied to the tool call's signal (Q76, Q77).
  if (params?.cancel === true) {
    if (job.status !== "running") {
      return {
        content: [{ type: "text", text: `agent: job ${jobId} is not running (${job.status})` }],
        details: {},
        isError: true,
        structuredContent: { jobId, status: job.status } as unknown as StructuredContent,
      };
    }
    job.controller?.abort();
    job.status = "cancelled";
    delete job.controller;
    deleteActiveJob(jobId);
    clearStepWidget(job.labels);
    appendJob(runtime.pi, { jobId, status: "cancelled", at: Date.now() });
    return {
      content: [
        {
          type: "text",
          text: `agent: job ${jobId} cancelled; ${job.steps.length} step(s) had finished`,
        },
      ],
      details: {},
      structuredContent: { jobId, status: "cancelled" } as unknown as StructuredContent,
    };
  }

  if (job.status === "running") {
    return {
      content: [
        {
          type: "text",
          text: `agent: job ${jobId} is still running; you will be woken when it finishes — do not poll`,
        },
      ],
      details: {},
      structuredContent: { jobId, status: "running" } as unknown as StructuredContent,
    };
  }

  // Interrupted: the parent restarted mid-run, so nothing will ever finish it (Q72).
  if (job.status === "interrupted") {
    deleteJob(jobId);
    const where = job.sessionFile === undefined ? "" : `; session=${job.sessionFile}`;
    return {
      content: [
        {
          type: "text",
          text: `agent: job ${jobId} was interrupted by a restart${where}`,
        },
      ],
      details: {},
      isError: true,
      structuredContent: {
        jobId,
        status: "interrupted",
        sessionFile: job.sessionFile ?? null,
      } as unknown as StructuredContent,
    };
  }

  // Cancelled: the caller stopped it, so there is no digest to hand back (Q77).
  if (job.status === "cancelled") {
    deleteJob(jobId);
    return {
      content: [
        {
          type: "text",
          text: `agent: job ${jobId} was cancelled; ${job.steps.length} step(s) had finished`,
        },
      ],
      details: {},
      isError: true,
      structuredContent: { jobId, status: "cancelled" } as unknown as StructuredContent,
    };
  }

  // Completed or failed: hand back the result and drop the job from memory.
  deleteJob(jobId);

  if (job.status === "failed") {
    return {
      content: [{ type: "text", text: `agent: job ${jobId} failed: ${job.error ?? "unknown error"}` }],
      details: {},
      isError: true,
      structuredContent: { jobId, status: "failed", error: job.error ?? "unknown error" } as unknown as StructuredContent,
    };
  }

  // A job restored from the branch has metadata but no digest (Q72): the child's own
  // session file holds the conversation, so point at it instead of pretending.
  if (job.result === undefined) {
    const where = job.sessionFile === undefined ? "" : `; session=${job.sessionFile}`;
    return {
      content: [
        {
          type: "text",
          text: `agent: job ${jobId} completed before the restart; digest not retained${where}`,
        },
      ],
      details: {},
      structuredContent: {
        jobId,
        status: "completed",
        sessionFile: job.sessionFile ?? null,
      } as unknown as StructuredContent,
    };
  }

  const result = job.result!;
  return {
    content: [{ type: "text", text: job.content ?? result.text ?? "" }],
    details: result,
    structuredContent: result as unknown as StructuredContent,
  };
}
