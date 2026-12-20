/**
 * tests/wiring.test.ts — the handlers `src/index.ts` registers with the host.
 *
 * The module graph and the tool schema are covered elsewhere; this file covers the
 * three handlers that had no test: `resources_discover` (Q51), `before_provider_request`
 * (Q49) and the child's `tool_call` enforcement (Q17). A mock `ExtensionAPI` captures
 * the handlers, so no host and no child process are needed.
 */

import { existsSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
  return {
    ...actual,
    RpcClient: vi.fn(),
    getAgentDir: vi.fn(() => "/global/agents"),
  };
});

import briefExtension from "../src/index.ts";
import { RULES_ENV, writeRulesFile } from "../src/runner.ts";

type Handler = (...args: any[]) => any;

function makeApi(): { api: any; handlers: Record<string, Handler[]>; commands: Record<string, Handler> } {
  const handlers: Record<string, Handler[]> = {};
  const commands: Record<string, Handler> = {};
  const api = {
    on: vi.fn((event: string, handler: Handler) => {
      (handlers[event] ??= []).push(handler);
      return () => {};
    }),
    registerTool: vi.fn(),
    registerCommand: vi.fn((name: string, options: { handler: Handler }) => {
      commands[name] = options.handler;
    }),
    registerEntryRenderer: vi.fn(),
    registerFlag: vi.fn(),
    getFlag: vi.fn(() => undefined),
    events: { on: vi.fn(), emit: vi.fn() },
    ui: { notify: vi.fn() },
  };
  return { api, handlers, commands };
}

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  delete process.env[RULES_ENV];
  delete process.env.PI_AGENT_BRIEF_TEMPERATURE;
  delete process.env.PI_AGENT_BRIEF_SEED;
});

function childContext() {
  return {
    cwd: "/project",
    sessionManager: { getBranch: () => [] },
  };
}

describe("per-child display block (Q80)", () => {
  it("registers the brief-step entry renderer", () => {
    const { api } = makeApi();
    briefExtension(api);
    expect(api.registerEntryRenderer).toHaveBeenCalledWith("brief-step", expect.any(Function));
  });
});

describe("/brief-live (Q82)", () => {
  it("says so when no child is running, instead of opening an empty selector", async () => {
    const { api, commands } = makeApi();
    briefExtension(api);
    const notify = vi.fn();

    await commands["brief-live"]!("", { ui: { notify }, mode: "tui", hasUI: true });

    expect(notify).toHaveBeenCalledWith(
      expect.stringContaining("No brief children are running"),
      "info",
    );
  });
});

describe("/brief-cancel (Q85)", () => {
  it("says so when no background job is running", async () => {
    const { api, commands } = makeApi();
    briefExtension(api);
    const notify = vi.fn();

    await commands["brief-cancel"]!("", { ui: { notify }, mode: "tui", hasUI: true });

    expect(notify).toHaveBeenCalledWith(
      expect.stringContaining("no background jobs are running"),
      "info",
    );
  });
});

describe("resources_discover (Q51)", () => {
  it("hands the package's prompt and skill directories to the host", async () => {
    const { api, handlers } = makeApi();
    briefExtension(api);

    const result = await handlers.resources_discover![0]!();
    expect(result.promptPaths).toHaveLength(1);
    expect(result.skillPaths).toHaveLength(1);
    expect(result.promptPaths[0]).toMatch(/prompts$/);
    expect(result.skillPaths[0]).toMatch(/skills$/);
    expect(existsSync(result.promptPaths[0])).toBe(true);
    expect(existsSync(result.skillPaths[0])).toBe(true);
  });
});

describe("before_agent_start catalog (Q75)", () => {
  it("injects the agent catalog as a system-prompt section", async () => {
    const { api, handlers } = makeApi();
    briefExtension(api);
    await handlers.session_start![0]!({}, childContext());

    const systemPromptOptions: { sections: Record<string, string> } = { sections: {} };
    await handlers.before_agent_start![0]!({
      messageType: "user",
      prompt: "review the code",
      systemPromptOptions,
    });

    const catalog = systemPromptOptions.sections.brief_catalog;
    expect(catalog).toContain("Agents (pass to brief({agent: ...})):");
    expect(catalog).toContain("reviewer");
    expect(catalog).toContain("scout");
    expect(catalog).toContain("worker");
    expect(catalog).toContain("brief({skills: [...]})");
  });
});

describe("before_provider_request (Q49)", () => {
  it("forces the temperature and seed the parent passed in the environment", async () => {
    const handoff = writeRulesFile([], "/project");
    cleanups.push(handoff.cleanup);
    process.env[RULES_ENV] = handoff.path;
    process.env.PI_AGENT_BRIEF_TEMPERATURE = "0.3";
    process.env.PI_AGENT_BRIEF_SEED = "42";

    const { api, handlers } = makeApi();
    briefExtension(api);
    await handlers.session_start![0]!({}, childContext());

    const payload: Record<string, unknown> = { model: "x" };
    const result = await handlers.before_provider_request![0]!({ payload });
    expect(result.temperature).toBe(0.3);
    expect(result.seed).toBe(42);
  });

  it("leaves the payload untouched in the parent role", async () => {
    const { api, handlers } = makeApi();
    briefExtension(api);

    const payload: Record<string, unknown> = { model: "x" };
    const result = await handlers.before_provider_request![0]!({ payload });
    expect(result).toBeUndefined();
    expect(payload).toEqual({ model: "x" });
  });

  it("ignores an out-of-range temperature and a non-integer seed", async () => {
    const handoff = writeRulesFile([], "/project");
    cleanups.push(handoff.cleanup);
    process.env[RULES_ENV] = handoff.path;
    process.env.PI_AGENT_BRIEF_TEMPERATURE = "9";
    process.env.PI_AGENT_BRIEF_SEED = "1.5";

    const { api, handlers } = makeApi();
    briefExtension(api);
    await handlers.session_start![0]!({}, childContext());

    const payload: Record<string, unknown> = { model: "x" };
    await handlers.before_provider_request![0]!({ payload });
    expect(payload).toEqual({ model: "x" });
  });
});

describe("tool_call enforcement (Q17)", () => {
  it("blocks a call the rules deny", async () => {
    const handoff = writeRulesFile([{ action: "*", resource: "*", effect: "deny" }], "/project");
    cleanups.push(handoff.cleanup);
    process.env[RULES_ENV] = handoff.path;

    const { api, handlers } = makeApi();
    briefExtension(api);
    await handlers.session_start![0]!({}, childContext());

    const block = await handlers.tool_call![0]!({
      toolName: "read",
      input: { path: "src/a.ts" },
    });
    expect(block.block).toBe(true);
    expect(block.reason).toContain("denied");
  });

  it("allows a call no rule matches", async () => {
    const handoff = writeRulesFile([{ action: "bash", resource: "git *", effect: "deny" }], "/project");
    cleanups.push(handoff.cleanup);
    process.env[RULES_ENV] = handoff.path;

    const { api, handlers } = makeApi();
    briefExtension(api);
    await handlers.session_start![0]!({}, childContext());

    const result = await handlers.tool_call![0]!({
      toolName: "read",
      input: { path: "src/a.ts" },
    });
    expect(result).toBeUndefined();
  });

  it("blocks every call when the rules file is set but unreadable", async () => {
    process.env[RULES_ENV] = "/definitely/not/a/rules/file.json";

    const { api, handlers } = makeApi();
    briefExtension(api);
    await handlers.session_start![0]!({}, childContext());

    const block = await handlers.tool_call![0]!({
      toolName: "read",
      input: { path: "src/a.ts" },
    });
    expect(block.block).toBe(true);
    expect(block.reason).toContain("permission rules are unusable");
  });
});
