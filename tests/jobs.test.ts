/**
 * jobs.test.ts — the background job store. The wake-up queue (Q108) is the part that
 * matters: a job must be reported at most once, and a cancelled or interrupted job must
 * never wake the session. A job that is reported stays in the store, so `agent-result`
 * can still hand its digest back to a programmatic caller.
 */

import { beforeEach, describe, expect, it } from "vitest";
import { clearJobs, getJob, restoreJobs, setJob, takeUnreported } from "../src/jobs.ts";

beforeEach(() => {
  clearJobs();
});

describe("takeUnreported (Q108)", () => {
  it("returns a completed job once and marks it reported", () => {
    setJob("a", { status: "completed", steps: [], content: "digest" });
    expect(takeUnreported().map(({ jobId }) => jobId)).toEqual(["a"]);
    expect(takeUnreported()).toEqual([]);
  });

  it("returns a failed job", () => {
    setJob("b", { status: "failed", steps: [], error: "boom" });
    expect(takeUnreported().map(({ jobId }) => jobId)).toEqual(["b"]);
  });

  it("never wakes for a running, cancelled or interrupted job", () => {
    setJob("run", { status: "running", steps: [] });
    setJob("cancel", { status: "cancelled", steps: [] });
    setJob("interrupted", { status: "interrupted", steps: [] });
    expect(takeUnreported()).toEqual([]);
  });

  it("keeps the job in the store so agent-result can still read it", () => {
    setJob("c", { status: "completed", steps: [], content: "digest" });
    takeUnreported();
    expect(getJob("c")?.content).toBe("digest");
  });

  it("carries the job id with the job, because the map key is not part of the value", () => {
    setJob("agent-42", { status: "completed", steps: [], content: "digest" });
    const [entry] = takeUnreported();
    expect(entry?.jobId).toBe("agent-42");
    expect(entry?.job.content).toBe("digest");
  });

  it("marks a restored job reported, so a restart does not wake the session", () => {
    restoreJobs([{ jobId: "old", status: "completed", durationMs: 5_000 }]);
    expect(takeUnreported()).toEqual([]);
    expect(getJob("old")?.durationMs).toBe(5_000);
  });
});
