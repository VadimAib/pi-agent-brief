/**
 * tests/wiring.test.ts — the handlers `src/index.ts` registers with the host.
 *
 * The module graph and the tool schema are covered elsewhere; this file covers the
 * three handlers that had no test: `resources_discover` (Q51), `before_provider_request`
 * (Q49) and the child's `tool_call` enforcement (Q17). A mock `ExtensionAPI` captures
 * the handlers, so no host and no child process are needed.
 */

import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
  return {
    ...actual,
    RpcClient: vi.fn(),
    getAgentDir: vi.fn(() => "/global/agents"),
  };
});

import agentExtension from "../src/index.ts";
import { clearJobs, setJob } from "../src/jobs.ts";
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
    sendMessage: vi.fn(),
    getFlag: vi.fn((name: string) => (name === "agent-sync" ? "true" : undefined)),
    events: { on: vi.fn(), emit: vi.fn() },
    ui: { notify: vi.fn() },
  };
  return { api, handlers, commands };
}

const cleanups: Array<() => void> = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  clearJobs();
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
  it("registers the agent-step entry renderer", () => {
    const { api } = makeApi();
    agentExtension(api);
    expect(api.registerEntryRenderer).toHaveBeenCalledWith("agent-step", expect.any(Function));
  });
});

describe("/agent-cancel (Q85)", () => {
  it("says so when no background job is running", async () => {
    const { api, commands } = makeApi();
    agentExtension(api);
    const notify = vi.fn();

    await commands["agent-cancel"]!("", { ui: { notify }, mode: "tui", hasUI: true });

    expect(notify).toHaveBeenCalledWith(
      expect.stringContaining("no background jobs are running"),
      "info",
    );
  });
});

describe("resources_discover (Q51)", () => {
  it("registers no package prompts or skills — the extension supplies agents only", async () => {
    const { api, handlers } = makeApi();
    agentExtension(api);

    expect(handlers.resources_discover).toBeUndefined();
  });
});

describe("agent tool description", () => {
  it("lists the shipped agents in the tool description", () => {
    const { api } = makeApi();
    agentExtension(api);

    const call = api.registerTool.mock.calls.find(([tool]: [{ name: string }]) => tool.name === "agent");
    expect(call).toBeDefined();
    const description: string = call![0].description;
    expect(description).toContain("Available agents:");
    for (const name of ["scout", "worker", "reviewer"]) {
      expect(description).toContain(`"${name}"`);
    }
    expect(description).toContain("/agents");
  });
});

describe("before_agent_start catalog (Q75)", () => {
  it("injects the agent catalog as a system-prompt section", async () => {
    const { api, handlers } = makeApi();
    agentExtension(api);
    await handlers.session_start![0]!({}, childContext());

    const systemPromptOptions: { sections: Record<string, string> } = { sections: {} };
    await handlers.before_agent_start![0]!({
      messageType: "user",
      prompt: "review the code",
      systemPromptOptions,
    });

    const catalog = systemPromptOptions.sections.agent_catalog;
    expect(catalog).toContain('Agents (pass a name as agent: "..."):');
    expect(catalog).toContain("reviewer");
    expect(catalog).toContain("scout");
    expect(catalog).toContain("worker");
    expect(catalog).toContain('agent({task: "...", skills: ["..."]})');
  });

  it("does not inject the catalog into a child process", async () => {
    const { api, handlers } = makeApi();
    agentExtension(api);
    const previous = process.env.PI_AGENT_BRIEF_RULES;
    process.env.PI_AGENT_BRIEF_RULES = "/tmp/rules.json";
    try {
      await handlers.session_start![0]!({}, childContext());
      const systemPromptOptions: { sections: Record<string, string> } = { sections: {} };
      await handlers.before_agent_start![0]!({
        messageType: "user",
        prompt: "review the code",
        systemPromptOptions,
      });
      expect(systemPromptOptions.sections.agent_catalog).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.PI_AGENT_BRIEF_RULES;
      else process.env.PI_AGENT_BRIEF_RULES = previous;
    }
  });
});

describe("wake-up on a finished background job (Q108)", () => {
  it("pushes the digest into the session and starts a turn", async () => {
    const { api, handlers } = makeApi();
    agentExtension(api);
    await handlers.session_start![0]!({}, childContext());

    setJob("agent-test", {
      status: "completed",
      steps: [],
      content: "[scout ok dur=12s tokens=1]",
      durationMs: 12_000,
    });
    await handlers.agent_settled![0]!({ aborted: false });

    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    const [message, options] = api.sendMessage.mock.calls[0]!;
    expect(message.customType).toBe("agent-job");
    expect(message.content).toContain("finished in 12s");
    expect(message.content).toContain("[scout ok dur=12s tokens=1]");
    expect(message.display).toBe(true);
    expect(options).toEqual({ triggerTurn: true });
  });

  it("does not start a turn after an abort", async () => {
    const { api, handlers } = makeApi();
    agentExtension(api);
    await handlers.session_start![0]!({}, childContext());

    setJob("agent-test", { status: "completed", steps: [], content: "digest" });
    await handlers.agent_settled![0]!({ aborted: true });

    expect(api.sendMessage.mock.calls[0]![1]).toEqual({ triggerTurn: false });
  });

  it("reports a job at most once", async () => {
    const { api, handlers } = makeApi();
    agentExtension(api);
    await handlers.session_start![0]!({}, childContext());

    setJob("agent-test", { status: "completed", steps: [], content: "digest" });
    await handlers.agent_settled![0]!({ aborted: false });
    await handlers.agent_settled![0]!({ aborted: false });

    expect(api.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("never wakes for a cancelled job", async () => {
    const { api, handlers } = makeApi();
    agentExtension(api);
    await handlers.session_start![0]!({}, childContext());

    setJob("agent-test", { status: "cancelled", steps: [] });
    await handlers.agent_settled![0]!({ aborted: false });

    expect(api.sendMessage).not.toHaveBeenCalled();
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
    agentExtension(api);
    await handlers.session_start![0]!({}, childContext());

    const payload: Record<string, unknown> = { model: "x" };
    const result = await handlers.before_provider_request![0]!({ payload });
    expect(result.temperature).toBe(0.3);
    expect(result.seed).toBe(42);
  });

  it("leaves the payload untouched in the parent role", async () => {
    const { api, handlers } = makeApi();
    agentExtension(api);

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
    agentExtension(api);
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
    agentExtension(api);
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
    agentExtension(api);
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
    agentExtension(api);
    await handlers.session_start![0]!({}, childContext());

    const block = await handlers.tool_call![0]!({
      toolName: "read",
      input: { path: "src/a.ts" },
    });
    expect(block.block).toBe(true);
    expect(block.reason).toContain("permission rules are unusable");
  });
});

describe("kernel confinement approval (Q-confinement)", () => {
  it("registers the agent tool and the ALLOW_KERNEL_FLAG", () => {
    const { api } = makeApi();
    agentExtension(api);

    // The tool is registered immediately when agentExtension is called
    const call = api.registerTool.mock.calls.find(([tool]: [{ name: string }]) => tool.name === "agent");
    expect(call).toBeDefined();

    // The ALLOW_KERNEL_FLAG should be registered
    const flagCalls = api.registerFlag.mock.calls as Array<[string, { type: string }]>;
    const allowKernelCall = flagCalls.find(([name]) => name === "agent-allow-kernel");
    expect(allowKernelCall).toBeDefined();
    expect(allowKernelCall?.[1].type).toBe("string");
  });
});
