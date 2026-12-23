/**
 * tests/forks.test.ts — decisions from the 2026-12-19 real-task run, pinned as they behave.
 *
 * A fork is an open decision with two or more options. This file records what the code
 * does, so a fork the code already answers stops needing a human and a fork it does not
 * answer stays visibly open. Forks marked IMPLEMENTED were approved and built in 0.2.0;
 * their tests assert the new behaviour.
 *
 * The ids are the ones the changelog and the commit messages use:
 *   F24 call line, F25 progress, F26 writer serialization, F27 resume,
 *   F28 default ceilings, F29 task context, F30 foreground, F31 multi-step result.
 * A failing test means the behaviour changed without the record being updated.
 */

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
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
import type { RunOutcome, RunRequest } from "../src/runner.ts";

type Handler = (...args: any[]) => any;

interface Api {
  api: any;
  handlers: Record<string, Handler[]>;
  commands: Record<string, Handler>;
  tool: (name?: string) => any;
}

function makeApi(): Api {
  const handlers: Record<string, Handler[]> = {};
  const definitions: Record<string, any> = {};
  const commands: Record<string, Handler> = {};
  const api = {
    on: vi.fn((event: string, handler: Handler) => {
      (handlers[event] ??= []).push(handler);
      return () => {};
    }),
    registerTool: vi.fn((tool: any) => {
      definitions[tool.name] = tool;
    }),
    registerCommand: vi.fn((name: string, options: { handler: Handler }) => {
      commands[name] = options.handler;
    }),
    registerEntryRenderer: vi.fn(),
    registerFlag: vi.fn(),
    getFlag: vi.fn((name: string) => (name === "agent-sync" ? "true" : undefined)),
    appendUsage: vi.fn(),
    appendEntry: vi.fn(),
    events: { on: vi.fn(), emit: vi.fn() },
    ui: { notify: vi.fn(), setWidget: vi.fn() },
  };
  return { api, handlers, commands, tool: (name = "agent") => definitions[name] };
}

function outcome(text: string): RunOutcome {
  return {
    status: "ok",
    text,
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

/** Load the extension, run `session_start`, and hand back the registered tool. */
async function setup(): Promise<Api> {
  const made = makeApi();
  agentExtension(made.api);
  await made.handlers.session_start![0]!({}, ctx);
  return made;
}

afterEach(() => {
  mocks.runChild.mockReset();
  mocks.createClient.mockReset();
  mocks.createClient.mockReturnValue({});
});

function srcFiles(): string[] {
  const dir = join(process.cwd(), "src");
  return readdirSync(dir)
    .filter((name) => name.endsWith(".ts"))
    .map((name) => readFileSync(join(dir, name), "utf-8"));
}

describe("F24 — the call line (implemented)", () => {
  it("marks a worker step as serialized and leaves a scout step unmarked", async () => {
    const { tool } = await setup();
    const line = (args: unknown) => tool().renderCall(args, {} as never).render(120).join("\n");

    expect(line({ tasks: [{ task: "a" }] })).toContain("worker-1*");
    expect(line({ tasks: [{ agent: "scout", task: "b" }] })).toContain("scout-1");
    expect(line({ tasks: [{ agent: "scout", task: "b" }] })).not.toContain("scout-1*");
  });
});

describe("F25 — is there a progress channel? (implemented, Q63)", () => {
  it("reports each completed step through onUpdate", async () => {
    const { tool } = await setup();
    mocks.runChild.mockImplementation(async (request: RunRequest) => outcome(`done ${request.agent.name}`));
    const onUpdate = vi.fn();

    await tool().execute("call-1", { tasks: [{ task: "a" }, { task: "b" }], background: false }, undefined, onUpdate, ctx);

    expect(onUpdate).toHaveBeenCalledTimes(2);
    // The first update carries one step, the second carries both.
    expect(onUpdate.mock.calls[0]![0].content[0].text).toContain("worker-1");
    expect(onUpdate.mock.calls[0]![0].content[0].text).not.toContain("worker-2");
    expect(onUpdate.mock.calls[1]![0].content[0].text).toContain("worker-2");
  });
});

describe("Q80 — one display block per child", () => {
  it("appends a agent-step entry per finished step", async () => {
    const made = await setup();
    mocks.runChild.mockImplementation(async (request: RunRequest) => outcome(`done ${request.agent.name}`));

    await made.tool().execute(
      "call-1",
      { tasks: [{ task: "a", label: "first" }, { task: "b", label: "second" }], background: false },
      undefined,
      undefined,
      ctx,
    );

    const appended = made.api.appendEntry.mock.calls.filter(
      ([type]: [string]) => type === "agent-step",
    );
    expect(appended).toHaveLength(2);
    expect(appended.map(([, data]: [string, { label: string }]) => data.label)).toEqual([
      "first",
      "second",
    ]);
  });

  it("keeps the digest out of the entry, so the session file does not hold it twice", async () => {
    const made = await setup();
    mocks.runChild.mockImplementation(async () => outcome("x".repeat(5_000)));

    await made.tool().execute("call-1", { task: "one", background: false }, undefined, undefined, ctx);

    const [, data] = made.api.appendEntry.mock.calls.find(
      ([type]: [string]) => type === "agent-step",
    )!;
    expect(data.preview).toHaveLength(1_000);
    expect(data.previewTruncated).toBe(true);
  });
});

describe("F31 — what shape does a multi-step result have? (implemented, Q64)", () => {
  it("structuredContent carries every step in `steps`, and the last step on top", async () => {
    const { tool } = await setup();
    mocks.runChild.mockImplementation(async (request: RunRequest) => outcome(`done ${request.agent.name}`));

    const result = await tool().execute(
      "call-1",
      { tasks: [{ task: "a", label: "first" }, { task: "b", label: "second" }], background: false },
      undefined,
      undefined,
      ctx,
    );

    expect(result.structuredContent.label).toBe("second");
    expect(result.structuredContent.steps.map((step: { label: string }) => step.label)).toEqual([
      "first",
      "second",
    ]);
    expect(result.content[0].text).toContain("first");
    expect(result.content[0].text).toContain("second");
  });

  it("a single call carries no steps array", async () => {
    const { tool } = await setup();
    mocks.runChild.mockImplementation(async () => outcome("done"));

    const result = await tool().execute("call-1", { task: "one", background: false }, undefined, undefined, ctx);

    expect(result.structuredContent.steps).toBeUndefined();
  });
});

describe("STATE — a misspelled skill name", () => {
  it("arms nothing and says nothing", async () => {
    const { tool } = await setup();
    const requests: RunRequest[] = [];
    mocks.runChild.mockImplementation(async (request: RunRequest) => {
      requests.push(request);
      return outcome("ok");
    });

    const result = await tool().execute(
      "call-1",
      { task: "do it", skills: ["review-checklst"], background: false },
      undefined,
      undefined,
      ctx,
    );

    expect(requests[0]!.skillPointers).toEqual([]);
    expect(result.content[0].text).not.toContain("review-checklst");
    expect(result.isError).toBeUndefined();
  });
});

describe("F27 / F30 — parameters the tool does and does not have", () => {
  it("F27: a resume parameter reopens a saved session (implemented, Q65)", async () => {
    const { tool } = await setup();
    expect(Object.keys(tool().parameters.properties)).toContain("resume");
  });

  it("F30: background is the default; the model cannot request synchronous mode (Q105)", async () => {
    const { tool } = await setup();
    expect(Object.keys(tool().parameters.properties)).not.toContain("background");
  });
});

describe("Q87 — the live step widget", () => {
  it("shows one row per child from the start, then clears when the call is over", async () => {
    const made = makeApi();
    agentExtension(made.api);
    const uiCtx = {
      ...ctx,
      hasUI: true,
      ui: { setWidget: vi.fn(), notify: vi.fn() },
    };
    await made.handlers.session_start![0]!({}, uiCtx);
    mocks.runChild.mockImplementation(async (request: RunRequest) => outcome(`done ${request.agent.name}`));

    await made.tool().execute(
      "call-1",
      { tasks: [{ task: "a", label: "first" }, { task: "b", label: "second" }], background: false },
      undefined,
      undefined,
      uiCtx,
    );

    const rows = uiCtx.ui.setWidget.mock.calls
      .map((call: unknown[]) => call[1])
      .filter((value: unknown): value is string[] => Array.isArray(value));
    expect(rows.some((value) => value.some((row) => row.includes("first")))).toBe(true);
    expect(rows.some((value) => value.some((row) => row.includes("second")))).toBe(true);
    // The widget is cleared when the call is over.
    expect(uiCtx.ui.setWidget).toHaveBeenLastCalledWith("agent-steps", undefined);
  });
});

describe("Q85 — the parent counts the child's spend and can cancel a job", () => {
  it("records each child's usage with appendUsage", async () => {
    const made = await setup();
    mocks.runChild.mockImplementation(async () => ({
      ...outcome("done"),
      usage: {
        input: 10,
        output: 5,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 15,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01, totalFromProvider: true },
      },
    }));

    await made.tool().execute(
      "call-1",
      { tasks: [{ task: "a", label: "first" }, { task: "b", label: "second" }], background: false },
      undefined,
      undefined,
      ctx,
    );

    const calls = made.api.appendUsage.mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[0]![0]).toMatchObject({ kind: "subagent", note: "first" });
    expect(calls[1]![0]).toMatchObject({ kind: "subagent", note: "second" });
  });

  it("records the model that actually ran, including a step override (Q95)", async () => {
    const made = await setup();
    mocks.runChild.mockImplementation(async () => ({
      ...outcome("done"),
      usage: {
        input: 1,
        output: 1,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, totalFromProvider: true },
      },
    }));

    await made.tool().execute(
      "call-1",
      { model: "call/model", tasks: [{ task: "a", label: "first", model: "step/model" }], background: false },
      undefined,
      undefined,
      ctx,
    );

    expect(made.api.appendUsage.mock.calls[0]![0]).toMatchObject({
      provider: "step",
      model: "model",
      note: "first",
    });
  });

  it("/agent-cancel aborts a running job and records it as cancelled", async () => {
    const made = await setup();
    let seen: AbortSignal | undefined;
    mocks.runChild.mockImplementation(async (request: RunRequest) => {
      seen = request.signal;
      await new Promise<void>((resolve) => {
        request.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      return { ...outcome("stopped"), status: "aborted" as const };
    });

    const start = await made.tool().execute(
      "call-1",
      { task: "x", background: true },
      undefined,
      undefined,
      ctx,
    );
    const jobId = start.structuredContent!.jobId;

    const select = vi.fn(async () => "cancel all");
    await made.commands["agent-cancel"]!("", {
      ui: { select, notify: vi.fn() },
      hasUI: true,
      mode: "tui",
    });

    expect(seen?.aborted).toBe(true);
    const cancelled = made.api.appendEntry.mock.calls.find(
      ([type, data]: [string, { jobId?: string; status?: string }]) =>
        type === "agent:job" && data.jobId === jobId && data.status === "cancelled",
    );
    expect(cancelled).toBeDefined();
    // Let the aborted run settle so the test does not leave a pending promise.
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it("persists exactly one agent:budget record per foreground call (Q102)", async () => {
    const made = await setup();
    mocks.runChild.mockImplementation(async (request: RunRequest) => outcome(`done ${request.agent.name}`));

    await made.tool().execute(
      "call-1",
      { tasks: [{ task: "a", label: "first" }, { task: "b", label: "second" }], background: false },
      undefined,
      undefined,
      ctx,
    );

    const budget = made.api.appendEntry.mock.calls.filter(
      ([type]: [string]) => type === "agent:budget",
    );
    expect(budget).toHaveLength(1);
  });
});

describe("F30 — background mode", () => {
  it("returns a jobId immediately and does not block", async () => {
    const { tool } = await setup();
    mocks.runChild.mockImplementation(async () => outcome("done"));

    const result = await tool().execute("call-1", { task: "x", background: true }, undefined, undefined, ctx);

    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      jobId: expect.any(String),
      status: "accepted",
    });
  });

  it("agent-result returns running while the job is in flight", async () => {
    const { tool } = await setup();
    let resolveStart: ((value?: unknown) => void) | undefined;
    mocks.runChild.mockImplementation(async () => {
      await new Promise((resolve) => {
        resolveStart = resolve;
      });
      return outcome("done");
    });

    const start = await tool().execute("call-1", { task: "x", background: true }, undefined, undefined, ctx);
    const jobId = start.structuredContent!.jobId;

    const resultTool = tool("agent-result");
    const running = await resultTool.execute("call-2", { jobId }, undefined, undefined, ctx);
    expect(running.structuredContent).toMatchObject({ jobId, status: "running" });

    setTimeout(() => resolveStart!(), 0);
    // Даём background-промису время на выполнение.
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it("agent-result collects the completed job and drops it from memory", async () => {
    const { tool } = await setup();
    mocks.runChild.mockImplementation(async () => outcome("done"));

    const start = await tool().execute("call-1", { task: "x", background: true }, undefined, undefined, ctx);
    const jobId = start.structuredContent!.jobId;

    // Даём background-промису время на выполнение.
    await new Promise((resolve) => setTimeout(resolve, 0));

    const resultTool = tool("agent-result");
    const collected = await resultTool.execute("call-2", { jobId }, undefined, undefined, ctx);
    expect(collected.isError).toBeUndefined();
    // The collected text is the same envelope + digest a foreground call returns.
    expect(collected.content[0].text).toContain("tokens=");
    expect(collected.content[0].text).toContain("done");

    // Job is dropped after collection.
    const again = await resultTool.execute("call-3", { jobId }, undefined, undefined, ctx);
    expect(again.isError).toBe(true);
    expect(again.content[0].text).toContain(`unknown job "${jobId}"`);
  });

  it("agent-result reports a failed job", async () => {
    const { tool } = await setup();
    mocks.runChild.mockImplementation(async () => {
      throw new Error("boom");
    });

    const start = await tool().execute("call-1", { task: "x", background: true }, undefined, undefined, ctx);
    const jobId = start.structuredContent!.jobId;

    await new Promise((resolve) => setTimeout(resolve, 0));

    const resultTool = tool("agent-result");
    const failed = await resultTool.execute("call-2", { jobId }, undefined, undefined, ctx);
    expect(failed.isError).toBe(true);
    expect(failed.content[0].text).toContain("boom");
  });

  it("cancel aborts the running child through its signal (Q77)", async () => {
    const { tool } = await setup();
    let seen: AbortSignal | undefined;
    let release: (() => void) | undefined;
    mocks.runChild.mockImplementation(async (request: RunRequest) => {
      seen = request.signal;
      await new Promise<void>((resolve) => {
        release = resolve;
        request.signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      return { ...outcome("stopped"), status: "aborted" as const };
    });

    const start = await tool().execute("call-1", { task: "x", background: true }, undefined, undefined, ctx);
    const jobId = start.structuredContent!.jobId;
    await new Promise((resolve) => setTimeout(resolve, 0));

    const resultTool = tool("agent-result");
    const cancelled = await resultTool.execute("call-2", { jobId, cancel: true }, undefined, undefined, ctx);
    expect(cancelled.structuredContent).toMatchObject({ jobId, status: "cancelled" });
    expect(seen?.aborted).toBe(true);

    // The job must not come back as completed when its last child finally returns.
    release?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const after = await resultTool.execute("call-3", { jobId }, undefined, undefined, ctx);
    expect(after.isError).toBe(true);
    expect(after.content[0].text).toContain("was cancelled");
  });

  it("cancel refuses a job that is not running", async () => {
    const { tool } = await setup();
    mocks.runChild.mockImplementation(async () => outcome("done"));

    const start = await tool().execute("call-1", { task: "x", background: true }, undefined, undefined, ctx);
    const jobId = start.structuredContent!.jobId;
    await new Promise((resolve) => setTimeout(resolve, 0));

    const resultTool = tool("agent-result");
    const refused = await resultTool.execute("call-2", { jobId, cancel: true }, undefined, undefined, ctx);
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain("is not running (completed)");
  });

  it("background tasks[] returns jobId immediately and does not block", async () => {
    const { tool } = await setup();
    mocks.runChild.mockImplementation(async (request: RunRequest) => outcome(`done ${request.agent.name}`));

    const result = await tool().execute(
      "call-1",
      { tasks: [{ task: "a" }, { task: "b" }], background: true },
      undefined,
      undefined,
      ctx,
    );

    expect(result.isError).toBeUndefined();
    expect(result.structuredContent).toMatchObject({
      jobId: expect.any(String),
      status: "accepted",
    });
    const jobId = result.structuredContent!.jobId;

    // Даём background-промису время на выполнение.
    await new Promise((resolve) => setTimeout(resolve, 0));

    const resultTool = tool("agent-result");
    const collected = await resultTool.execute("call-2", { jobId }, undefined, undefined, ctx);
    expect(collected.isError).toBeUndefined();
    expect(collected.content[0].text).toContain("worker");
    expect(collected.content[0].text).toContain("done worker");
  });
});

describe("F4 / F6 / F9 — features the source does not contain", () => {
  it("F6: no cross-extension API is published", () => {
    expect(srcFiles().some((text) => text.includes("Symbol.for("))).toBe(false);
  });

  it("F9: the launch widget is the only fleet surface (Q87); the full fleet view is out", () => {
    const src = srcFiles().join("\n");
    // The launch rows are drawn through ctx.ui.setWidget under the agent-steps key.
    expect(src).toContain('const STEP_WIDGET_KEY = "agent-steps"');
    expect(src).toContain("setWidget");
    // No separate fleet-view surface beyond the launch widget.
    expect(src).not.toMatch(/fleet/i);
  });

  it("F4: sandbox is integrated via pi-confinement-core (reversed from original)", () => {
    const src = srcFiles().join("\n");
    expect(src).toContain("wrapSpawn");
    expect(src).toContain("pi-confinement-core");
    expect(src).toContain("killTree");
  });
});

describe("F15 / F21 — configuration forks", () => {
  it("F15: peer dependencies are pinned to a floor and a major ceiling", () => {
    const pkg = JSON.parse(readFileSync(join(process.cwd(), "package.json"), "utf-8"));
    expect(pkg.peerDependencies["@earendil-works/pi-coding-agent"]).toBe(">=1.10.0 <2");
    expect(pkg.peerDependencies["@earendil-works/pi-tui"]).toBe(">=1.10.0 <2");
    expect(pkg.peerDependencies.typebox).toBe(">=1.3.27 <2");
  });

  it("F21: the audit findings are documented as accepted", () => {
    const text = readFileSync(join(process.cwd(), "SECURITY.md"), "utf-8");
    expect(text).toContain("Known dependency findings");
  });
});

describe("F25 — progress must not fail the run", () => {
  it("a throwing onUpdate leaves the result intact", async () => {
    const { tool } = await setup();
    mocks.runChild.mockImplementation(async () => outcome("done"));
    const onUpdate = vi.fn(() => {
      throw new Error("render failed");
    });

    const result = await tool().execute("call-1", { tasks: [{ task: "a" }], background: false }, undefined, onUpdate, ctx);

    expect(result.structuredContent.label).toBe("worker-1");
    expect(result.isError).toBeUndefined();
  });
});

describe("F31 — chain[] carries steps too", () => {
  it("a chain call reports every step in `steps`", async () => {
    const { tool } = await setup();
    mocks.runChild.mockImplementation(async (request: RunRequest) => outcome(`done ${request.agent.name}`));

    const result = await tool().execute(
      "call-1",
      { chain: [{ task: "a", label: "first" }, { task: "b", label: "second" }], background: false },
      undefined,
      undefined,
      ctx,
    );

    expect(result.structuredContent.steps.map((step: { label: string }) => step.label)).toEqual([
      "first",
      "second",
    ]);
  });
});

describe("F8 — output file streaming is absent", () => {
  it("no source writes per-child JSONL transcripts to disk for output streaming", () => {
    // F8: Option A (in-memory, truncate) is current. Option B (JSONL per child on disk)
    // is a new disk failure mode and is not implemented.
    // Exclude comments: a doc example in result.ts mentions .jsonl but does not stream.
    const nonCommentLines = srcFiles().flatMap((text) =>
      text.split("\n").filter((line) => !line.trimStart().startsWith("*") && !line.trimStart().startsWith("//")),
    );
    const streamWrites = nonCommentLines.some(
      (line) =>
        line.includes("createWriteStream") || line.includes("WriteStream") || /\.jsonl/i.test(line),
    );
    expect(streamWrites).toBe(false);
  });
});

describe("F36 — per-step model selection (implemented, Q95)", () => {
  it("the schema accepts `model` on the call and on each step", async () => {
    const { tool } = await setup();
    const params = tool().parameters.properties;
    expect(Object.keys(params)).toContain("model");
    expect(Object.keys(params.tasks.items.properties)).toContain("model");
    expect(Object.keys(params.chain.items.properties)).toContain("model");
  });

  it("a step's model wins over the call's model", async () => {
    const made = await setup();
    mocks.runChild.mockImplementation(async () => outcome("done"));

    await made.tool().execute(
      "call-1",
      {
        model: "call/model",
        tasks: [
          { task: "a", label: "first", model: "step/model" },
          { task: "b", label: "second" },
        ],
        background: false,
      },
      undefined,
      undefined,
      ctx,
    );

    const models = mocks.createClient.mock.calls.map((call: unknown[]) => call[4]);
    expect(models).toContain("step/model");
    expect(models).toContain("call/model");
  });

  it("no model anywhere leaves the inheritance chain untouched", async () => {
    const made = await setup();
    mocks.runChild.mockImplementation(async () => outcome("done"));

    await made.tool().execute("call-1", { task: "one", background: false }, undefined, undefined, ctx);

    expect((mocks.createClient.mock.calls[0] as unknown[])[4]).toBeUndefined();
  });
});

describe("Q105 — synchronous mode is a human decision", () => {
  /** Load the extension with an explicit flag map, so the sync flag can be absent. */
  async function setupWithFlags(flags: Record<string, string>): Promise<Api> {
    const made = makeApi();
    made.api.getFlag = vi.fn((name: string) => flags[name]);
    agentExtension(made.api);
    await made.handlers.session_start![0]!({}, ctx);
    return made;
  }

  it("does not expose `background` to the model", async () => {
    const { tool } = await setup();
    const properties = tool().parameters.properties as Record<string, unknown>;
    expect(properties.background).toBeUndefined();
  });

  it("ignores a model-supplied background: false without --agent-sync", async () => {
    mocks.runChild.mockImplementation(async () => outcome("done"));
    const made = await setupWithFlags({});
    const result = await made.tool().execute(
      "call-1",
      { task: "x", background: false },
      undefined,
      undefined,
      ctx,
    );
    // The model asked for sync, but the human did not opt in: the call stays background.
    expect(result.structuredContent).toMatchObject({ status: "accepted" });
    expect(result.structuredContent.jobId).toMatch(/^agent-/);
  });

  it("runs synchronously when --agent-sync is set", async () => {
    mocks.runChild.mockImplementation(async () => outcome("done"));
    const made = await setupWithFlags({ "agent-sync": "true" });
    const result = await made.tool().execute("call-1", { task: "x" }, undefined, undefined, ctx);
    expect(result.structuredContent).toMatchObject({ status: "ok" });
  });
});

describe("Q106 — a virtual parent model is not passed to the child", () => {
  it("inherits the physical model recorded on the last assistant message", async () => {
    mocks.runChild.mockImplementation(async () => outcome("done"));
    const { tool } = await setup();
    const virtualCtx = {
      ...ctx,
      model: { provider: "auto", id: "effort", api: "pi-virtual" },
      sessionManager: {
        getBranch: () => [
          {
            type: "message",
            message: {
              role: "assistant",
              provider: "kilofree",
              model: "nvidia/nemotron-3.5-super-vl:free",
            },
          },
        ],
      },
    };

    await tool().execute("call-1", { task: "x", background: false }, undefined, undefined, virtualCtx);

    // The child must not receive `auto/effort`: it does not load the router.
    expect((mocks.createClient.mock.calls[0] as unknown[])[2]).toMatchObject({
      model: { provider: "kilofree", model: "nvidia/nemotron-3.5-super-vl:free" },
    });
  });

  it("passes a physical parent model through unchanged", async () => {
    mocks.runChild.mockImplementation(async () => outcome("done"));
    const { tool } = await setup();

    await tool().execute("call-1", { task: "x", background: false }, undefined, undefined, ctx);

    expect((mocks.createClient.mock.calls[0] as unknown[])[2]).toMatchObject({
      model: { provider: "p", model: "m" },
    });
  });
});

describe("F11 / F12 / F13 / F19 / F20 / F23 — features the source does not contain", () => {
  it("F11: no worktree isolation is implemented", () => {
    expect(srcFiles().some((text) => /\bworktree\b/i.test(text))).toBe(false);
  });

  it("F12: no model routing or fallback is implemented", () => {
    expect(srcFiles().some((text) => /model.*(route|fallback|switch)/i.test(text))).toBe(false);
  });

  it("F13: no resume viewer UI is implemented", () => {
    expect(srcFiles().some((text) => /\bviewer\b/i.test(text))).toBe(false);
  });

  it("F19: no ACP delegation is implemented", () => {
    expect(srcFiles().some((text) => /ACP|Agent Client Protocol/i.test(text))).toBe(false);
  });

  it("F20: no multi-modal output is implemented", () => {
    expect(srcFiles().some((text) => /\b(image|audio|video|multimodal)\b/i.test(text))).toBe(false);
  });

  it("F23: no distributed execution is implemented", () => {
    // `cluster`, `worker_threads` are distributed-execution primitives and must not appear.
    // `net` as a module import (require("net") / import from "net") must not appear;
    // the string "fs+net" in a sandbox level name is not the `net` module.
    // `child_process` is used only by `killTree` (process tree termination for sandboxed
    // children), which is not distributed execution.
    expect(
      srcFiles().some(
        (text) => /\b(cluster|worker_threads)\b/i.test(text) || /from ["']net["']|require\(["']net["']\)/i.test(text),
      ),
    ).toBe(false);
    const childProcessUses = srcFiles().filter((text) => /\bchild_process\b/i.test(text));
    for (const text of childProcessUses) {
      expect(text).toContain("killTree");
    }
  });
});
