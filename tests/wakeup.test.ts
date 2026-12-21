/**
 * tests/wakeup.test.ts — Q108: a finished background job wakes the session.
 *
 * `tests/jobs.test.ts` pins `takeUnreported` and `tests/ui.test.ts` pins `jobReportText`;
 * this file pins the wiring between them: a background `agent` call settles, the debounce
 * fires, and `pi.sendMessage` carries the digest with `triggerTurn: true`. The runner is
 * mocked, so no child process is spawned and the test stays fast.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  runChild: vi.fn(),
  createClient: vi.fn(() => ({})),
}));

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
  return { ...actual, getAgentDir: vi.fn(() => "/nonexistent/agent-dir") };
});

vi.mock("../src/runner.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/runner.ts")>();
  return { ...actual, runChild: mocks.runChild, createClient: mocks.createClient };
});

import agentExtension from "../src/index.ts";
import { clearJobs } from "../src/jobs.ts";
import type { RunOutcome } from "../src/runner.ts";

type Handler = (...args: any[]) => any;

function makeApi(): {
  api: any;
  handlers: Record<string, Handler[]>;
  tool: (name?: string) => any;
} {
  const handlers: Record<string, Handler[]> = {};
  const definitions: Record<string, any> = {};
  const api = {
    on: vi.fn((event: string, handler: Handler) => {
      (handlers[event] ??= []).push(handler);
      return () => {};
    }),
    registerTool: vi.fn((tool: any) => {
      definitions[tool.name] = tool;
    }),
    registerCommand: vi.fn(),
    registerEntryRenderer: vi.fn(),
    registerFlag: vi.fn(),
    getFlag: vi.fn(() => undefined),
    appendUsage: vi.fn(),
    appendEntry: vi.fn(),
    sendMessage: vi.fn(),
    events: { on: vi.fn(), emit: vi.fn() },
    ui: { notify: vi.fn(), setWidget: vi.fn() },
  };
  return { api, handlers, tool: (name = "agent") => definitions[name] };
}

function outcome(text: string): RunOutcome {
  return {
    status: "ok",
    text,
    durationMs: 12_000,
    tokens: 10,
    cost: 0,
    contextPercent: 5,
    sessionFile: "/s.jsonl",
    stderr: "",
  };
}

const ctx = {
  cwd: process.cwd(),
  model: { provider: "p", id: "m" },
  thinkingLevel: "low",
  sessionManager: { getBranch: () => [] },
};

async function setup() {
  const made = makeApi();
  agentExtension(made.api);
  await made.handlers.session_start![0]!({}, ctx);
  return made;
}

afterEach(() => {
  mocks.runChild.mockReset();
  mocks.createClient.mockReset();
  mocks.createClient.mockReturnValue({});
  clearJobs();
});

describe("Q108 — a finished background job wakes the session", () => {
  it("sends the digest with triggerTurn once the job settles", async () => {
    const made = await setup();
    mocks.runChild.mockResolvedValue(outcome("the digest"));

    const started = await made.tool().execute(
      "call-1",
      { task: "x", background: true },
      undefined,
      undefined,
      ctx,
    );
    const jobId = started.structuredContent.jobId;

    await vi.waitFor(() => expect(made.api.sendMessage).toHaveBeenCalled(), { timeout: 2_000 });

    const [message, options] = made.api.sendMessage.mock.calls[0]!;
    expect(message.customType).toBe("agent-job");
    expect(message.content).toContain(jobId);
    expect(message.content).toContain("finished in ");
    expect(message.content).toContain("(completed)");
    expect(message.content).toContain("dur=12s");
    expect(message.content).toContain("the digest");
    expect(message.display).toBe(true);
    expect(options).toEqual({ triggerTurn: true });
  });

  it("reports a failed job with its error", async () => {
    const made = await setup();
    mocks.runChild.mockRejectedValue(new Error("boom"));

    await made.tool().execute("call-1", { task: "x", background: true }, undefined, undefined, ctx);

    await vi.waitFor(() => expect(made.api.sendMessage).toHaveBeenCalled(), { timeout: 2_000 });
    const [message] = made.api.sendMessage.mock.calls[0]!;
    expect(message.content).toContain("failed in ");
    expect(message.content).toContain("Error: boom");
  });
});
