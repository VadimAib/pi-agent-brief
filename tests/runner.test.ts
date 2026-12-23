/**
 * runner.test.ts — argument building, the rules handoff, and the run loop against a fake
 * client. The run-loop cases are the ones that matter: usage is accumulated on
 * `message_end`, and the budget has to fire *during* the run.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentConfig } from "../src/agents.ts";
import { parseAgentFile } from "../src/agents.ts";
import { emptyBudget, type BudgetScope } from "../src/budget.ts";
import {
  IDLE_WAIT_MAX_MS,
  RULES_ENV,
  RULES_VERSION,
  WRAP_UP_MESSAGE,
  assistantUsage,
  assistantHasText,
  buildArgs,
  composePrompt,
  isCheckoutEntry,
  noResultBody,
  readRulesFile,
  looksLikePiEntry,
  resolveChildModel,
  resolveChildThinking,
  resolveHostCliPath,
  runChild,
  splitModel,
  writeRulesFile,
  wrapWithSandboxArgv,
  childEnv,
  type ChildClient,
  type ChildStats,
} from "../src/runner.ts";

const scratch: string[] = [];
afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function agent(extra: Partial<AgentConfig> = {}): AgentConfig {
  return {
    name: "worker",
    description: "w",
    promptMode: "replace",
    extensions: true,
    skills: true,
    systemPrompt: "You are a worker.",
    source: "project",
    filePath: "/agents/worker.md",
    ...extra,
  };
}

function messageEnd(input: number, output: number, cost?: number): unknown {
  return {
    type: "message_end",
    message: {
      role: "assistant",
      usage: {
        input,
        output,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: input + output,
        ...(cost === undefined ? {} : { cost: { total: cost, totalFromProvider: true } }),
      },
    },
  };
}

interface FakeClient extends ChildClient {
  prompts: string[];
  followUps: string[];
  abortCount: number;
  startCount: number;
  stopCount: number;
  switches: string[];
  /** Messages `getMessages` returns; a test sets this to simulate a model-level failure. */
  messages: unknown[];
  /** Every argument `waitForIdle` was called with, so the host default can be asserted (Q76). */
  idleTimeouts: Array<number | undefined>;
}

function fakeClient(events: unknown[], stats: ChildStats = {}): FakeClient {
  const listeners: Array<(event: unknown) => void> = [];
  const client: FakeClient = {
    prompts: [],
    followUps: [],
    abortCount: 0,
    startCount: 0,
    stopCount: 0,
    switches: [],
    // A realistic clean stop: the last assistant message carries the text `getLastAssistantText`
    // returns. An empty `content` would mean "the model wrote nothing" (Q114).
    messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "the digest" }] }],
    idleTimeouts: [],
    async start() {
      client.startCount += 1;
    },
    async stop() {
      client.stopCount += 1;
    },
    onEvent(listener) {
      listeners.push(listener);
      return () => {
        const index = listeners.indexOf(listener);
        if (index >= 0) listeners.splice(index, 1);
      };
    },
    getStderr: () => "",
    async prompt(message) {
      client.prompts.push(message);
      for (const event of events) for (const listener of listeners) listener(event);
    },
    async followUp(message) {
      client.followUps.push(message);
    },
    async abort() {
      client.abortCount += 1;
    },
    async waitForIdle(timeout) {
      client.idleTimeouts.push(timeout);
    },
    async getSessionStats() {
      // A client that never started has no session, exactly like the real one.
      if (client.startCount === 0) throw new Error("Client not started");
      return { sessionFile: "/s.jsonl", tokens: { total: 0 }, cost: 0, contextUsage: { percent: 12 }, ...stats };
    },
    async getLastAssistantText() {
      if (client.startCount === 0) throw new Error("Client not started");
      return "the digest";
    },
    async getMessages() {
      return client.messages;
    },
    async switchSession(path) {
      client.switches.push(path);
    },
  };
  return client;
}

const callLimits: BudgetScope = { maxTokens: 1000 };
const sessionLimits: BudgetScope = { maxTokens: 1_000_000 };

function request(client: ChildClient, extra: Record<string, unknown> = {}) {
  return {
    agent: agent(),
    task: "do it",
    cwd: "/project",
    callLimits,
    sessionLimits,
    counter: { state: emptyBudget() },
    client,
    ...extra,
  } as Parameters<typeof runChild>[0];
}

describe("buildArgs", () => {
  it("passes the tool allowlist", () => {
    expect(buildArgs(agent({ tools: ["read", "grep"] }))).toContain("--tools");
    expect(buildArgs(agent({ tools: ["read", "grep"] }))).toContain("read,grep");
  });

  it("passes --no-tools for an empty allowlist", () => {
    expect(buildArgs(agent({ tools: [] }))).toContain("--no-tools");
  });

  it("passes the exclusion list", () => {
    const args = buildArgs(agent({ disallowedTools: ["bash"] }));
    expect(args).toContain("--exclude-tools");
    expect(args).toContain("bash");
  });

  it("appends or replaces the system prompt according to promptMode", () => {
    expect(buildArgs(agent({ promptMode: "append" }))).toContain("--append-system-prompt");
    expect(buildArgs(agent({ promptMode: "replace" }))).toContain("--system-prompt");
  });

  it("never passes --no-session, because resume and the envelope need a file (Q42)", () => {
    expect(buildArgs(agent())).not.toContain("--no-session");
  });

  it("passes --extension so the child enforces the rules wherever the package lives", () => {
    const args = buildArgs(agent(), "/pkg/index.ts");
    expect(args).toContain("--extension");
    expect(args).toContain("/pkg/index.ts");
  });

  it("omits --extension when no path is known", () => {
    expect(buildArgs(agent())).not.toContain("--extension");
  });

  it("omits the prompt flags for an empty system prompt", () => {
    expect(buildArgs(agent({ systemPrompt: "" }))).toEqual([]);
  });

  it("passes the agent's thinking level", () => {
    const args = buildArgs(agent({ thinking: "high", systemPrompt: "" }));
    expect(args).toEqual(["--thinking", "high"]);
  });

  it("passes an inherited thinking level when the agent sets none", () => {
    const args = buildArgs(agent({ systemPrompt: "" }), undefined, "max");
    expect(args).toEqual(["--thinking", "max"]);
  });

  it("omits --thinking when neither the agent nor the parent sets one", () => {
    expect(buildArgs(agent())).not.toContain("--thinking");
  });

  it("passes --no-skills when the agent disables skills", () => {
    const args = buildArgs(agent({ systemPrompt: "" }), undefined, undefined, false, true);
    expect(args).toEqual(["--no-skills"]);
  });
});

describe("splitModel", () => {
  it("splits provider from model id", () => {
    expect(splitModel("anthropic/claude-sonnet-4")).toEqual({
      provider: "anthropic",
      model: "claude-sonnet-4",
    });
  });

  it("keeps an empty provider when there is no slash", () => {
    expect(splitModel("claude-sonnet-4")).toEqual({ provider: "", model: "claude-sonnet-4" });
  });

  it("splits on the first slash only, so a model id may contain one", () => {
    expect(splitModel("openrouter/meta/llama")).toEqual({
      provider: "openrouter",
      model: "meta/llama",
    });
  });
});

describe("resolveChildModel / resolveChildThinking", () => {
  const parent = { model: { provider: "p", model: "m" }, thinking: "high" as const };

  it("prefers the agent's own model", () => {
    expect(resolveChildModel(agent({ model: "a/b" }), parent)).toEqual({ provider: "a", model: "b" });
  });

  it("inherits the parent's model when the agent sets none", () => {
    expect(resolveChildModel(agent(), parent)).toEqual({ provider: "p", model: "m" });
  });

  it("returns undefined when neither sets a model", () => {
    expect(resolveChildModel(agent(), {})).toBeUndefined();
  });

  it("prefers an explicit override over the agent and the parent (Q95)", () => {
    expect(resolveChildModel(agent({ model: "a/b" }), parent, "x/y")).toEqual({
      provider: "x",
      model: "y",
    });
  });

  it("an override wins even when the agent sets no model", () => {
    expect(resolveChildModel(agent(), parent, "x/y")).toEqual({ provider: "x", model: "y" });
  });

  it("an absent override keeps the agent-then-parent chain", () => {
    expect(resolveChildModel(agent({ model: "a/b" }), parent, undefined)).toEqual({
      provider: "a",
      model: "b",
    });
    expect(resolveChildModel(agent(), parent, undefined)).toEqual({ provider: "p", model: "m" });
  });

  it("prefers the agent's own thinking level", () => {
    expect(resolveChildThinking(agent({ thinking: "low" }), parent)).toBe("low");
  });

  it("inherits the parent's thinking level when the agent sets none", () => {
    expect(resolveChildThinking(agent(), parent)).toBe("high");
  });

  it("returns undefined when neither sets a thinking level", () => {
    expect(resolveChildThinking(agent(), {})).toBeUndefined();
  });
});

describe("composePrompt", () => {
  it("puts skill pointers before the task", () => {
    expect(composePrompt("do it", ["read /a before starting"])).toBe(
      "read /a before starting\n\ndo it",
    );
  });

  it("leaves the task alone when nothing is armed", () => {
    expect(composePrompt("do it", [])).toBe("do it");
  });

  it("prepends context before pointers and task (Q68)", () => {
    expect(composePrompt("do it", ["read /a before starting"], "scope: auth")).toBe(
      "scope: auth\n\nread /a before starting\n\ndo it",
    );
  });

  it("omits context when absent", () => {
    expect(composePrompt("do it", ["read /a"])).toBe(
      "read /a\n\ndo it",
    );
  });

  it("omits empty context", () => {
    expect(composePrompt("do it", [], "   ")).toBe("do it");
  });
});

describe("assistantUsage", () => {
  it("extracts usage from an assistant message_end", () => {
    expect(assistantUsage(messageEnd(1, 2))).toMatchObject({ input: 1, output: 2 });
  });

  it("ignores every other event and every other role", () => {
    expect(assistantUsage({ type: "turn_end" })).toBeUndefined();
    expect(assistantUsage({ type: "message_end", message: { role: "user" } })).toBeUndefined();
    expect(assistantUsage({ type: "message_end", message: { role: "assistant" } })).toBeUndefined();
    expect(assistantUsage(null)).toBeUndefined();
    expect(assistantUsage("nope")).toBeUndefined();
  });
});

describe("assistantHasText (Q114)", () => {
  it("is true when any text block carries text", () => {
    expect(assistantHasText({ content: [{ type: "text", text: "done" }] })).toBe(true);
    expect(
      assistantHasText({ content: [{ type: "thinking", thinking: "x" }, { type: "text", text: "done" }] }),
    ).toBe(true);
  });

  it("is false when the content has blocks but no text", () => {
    expect(assistantHasText({ content: [{ type: "thinking", thinking: "x" }] })).toBe(false);
    expect(assistantHasText({ content: [{ type: "tool_use", name: "read" }] })).toBe(false);
    expect(assistantHasText({ content: [] })).toBe(false);
    expect(assistantHasText({ content: [{ type: "text", text: "   " }] })).toBe(false);
  });

  it("is undefined when there is no content to inspect", () => {
    expect(assistantHasText(undefined)).toBeUndefined();
    expect(assistantHasText({})).toBeUndefined();
    expect(assistantHasText({ content: "not an array" })).toBeUndefined();
  });
});

describe("noResultBody (Q114)", () => {
  it("names the condition when there is no fragment", () => {
    expect(noResultBody("")).toBe(
      "the child stopped without writing a result: its last message carried no text",
    );
    expect(noResultBody("  \n ")).not.toContain("earlier turn");
  });

  it("keeps the fragment and says where it came from", () => {
    const body = noResultBody("partial answer");
    expect(body).toContain("stopped without writing a result");
    expect(body).toContain("from an earlier turn");
    expect(body).toContain("partial answer");
  });
});

describe("writeRulesFile / readRulesFile", () => {
  it("round-trips the rules and names them through the environment", () => {
    const rules = [{ action: "*", resource: "*", effect: "deny" as const }];
    const handoff = writeRulesFile(rules, "/project");
    scratch.push(join(handoff.path, ".."));
    expect(handoff.env[RULES_ENV]).toBe(handoff.path);
    const read = readRulesFile(handoff.env[RULES_ENV]);
    expect(read).toEqual({ file: { version: RULES_VERSION, cwd: "/project", rules } });
    handoff.cleanup();
  });

  it("returns undefined when the variable is not set", () => {
    expect(readRulesFile(undefined)).toBeUndefined();
    expect(readRulesFile("")).toBeUndefined();
  });

  it("reports a missing file instead of running with no rules", () => {
    const read = readRulesFile(join(tmpdir(), "pi-agent-brief-does-not-exist.json"));
    expect("error" in (read ?? {})).toBe(true);
  });

  it("reports invalid JSON", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-agent-brief-rules-"));
    scratch.push(dir);
    const path = join(dir, "rules.json");
    require("node:fs").writeFileSync(path, "{not json", "utf-8");
    expect("error" in (readRulesFile(path) ?? {})).toBe(true);
  });

  it("reports a version mismatch", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-agent-brief-rules-"));
    scratch.push(dir);
    const path = join(dir, "rules.json");
    require("node:fs").writeFileSync(path, JSON.stringify({ version: 99, cwd: "/p", rules: [] }), "utf-8");
    const read = readRulesFile(path);
    expect("error" in read! && read.error).toContain("version 99");
  });

  it("reports an invalid rule inside a valid file", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-agent-brief-rules-"));
    scratch.push(dir);
    const path = join(dir, "rules.json");
    require("node:fs").writeFileSync(
      path,
      JSON.stringify({ version: RULES_VERSION, cwd: "/p", rules: [{ action: "*", resource: "*", effect: "ask" }] }),
      "utf-8",
    );
    const read = readRulesFile(path);
    expect("error" in read! && read.error).toContain('"ask"');
  });

  it("writes a file the child can read without the parent's memory", () => {
    const handoff = writeRulesFile([], "/project");
    scratch.push(join(handoff.path, ".."));
    expect(JSON.parse(readFileSync(handoff.path, "utf-8"))).toEqual({
      version: RULES_VERSION,
      cwd: "/project",
      rules: [],
    });
    handoff.cleanup();
  });
});

describe("childEnv (TD-privacy-5)", () => {
  it("passes through only the PI_* namespace", () => {
    const env = childEnv({
      PI_API_KEY: "sk-secret",
      PI_BASE_URL: "https://proxy.example",
      PI_AGENT_BRIEF_TEMPERATURE: "0.2",
      GITHUB_TOKEN: "ghp_secret",
      ANTHROPIC_API_KEY: "sk-ant-secret",
      PATH: "/usr/bin",
      "": "empty-key",
    });
    expect(env).toEqual({
      PI_API_KEY: "sk-secret",
      PI_BASE_URL: "https://proxy.example",
      PI_AGENT_BRIEF_TEMPERATURE: "0.2",
    });
  });

  it("drops every caller-side secret and leaves an empty object when nothing matches", () => {
    expect(childEnv({ GITHUB_TOKEN: "x", API_KEY: "y", PATH: "/bin" })).toEqual({});
    expect(childEnv({})).toEqual({});
  });
});

describe("looksLikePiEntry", () => {
  it("accepts the host CLI inside its package", () => {
    expect(
      looksLikePiEntry("C:\\x\\node_modules\\@earendil-works\\pi-coding-agent\\dist\\bundle\\cli.js"),
    ).toBe(true);
    expect(looksLikePiEntry("/home/u/node_modules/@earendil-works/pi-coding-agent/dist/cli.js")).toBe(
      true,
    );
  });

  it("accepts the managed launcher", () => {
    expect(looksLikePiEntry("C:\\Users\\u\\.pi\\agent\\bin\\pi-launcher.js")).toBe(true);
  });

  it("rejects an unrelated entry such as a test runner", () => {
    expect(looksLikePiEntry("/repo/node_modules/vitest/vitest.mjs")).toBe(false);
    expect(looksLikePiEntry("/repo/dist/cli.js")).toBe(false);
  });
});

describe("resolveHostCliPath", () => {
  it("returns an absolute path to an existing CLI entry", () => {
    const path = resolveHostCliPath();
    expect(path).toBeDefined();
    expect(isAbsolute(path!)).toBe(true);
    expect(readFileSync(path!, "utf-8").length).toBeGreaterThan(0);
  });

  it("points at the host package's declared bin, not a cwd-relative guess", () => {
    const path = resolveHostCliPath()!;
    expect(path).toContain("@earendil-works");
    expect(path.endsWith("cli.js")).toBe(true);
  });

  it("falls back to the running entry when the host package is not resolvable", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-agent-brief-entry-"));
    scratch.push(dir);
    const launcher = join(dir, "pi-launcher.js");
    require("node:fs").writeFileSync(launcher, "");
    const path = resolveHostCliPath(launcher, () => {
      throw new Error("not a sibling dependency");
    });
    expect(path).toBe(launcher);
  });

  it("returns undefined when neither source resolves", () => {
    expect(
      resolveHostCliPath("/definitely/not/here.js", () => {
        throw new Error("not a sibling dependency");
      }),
    ).toBeUndefined();
  });
});

describe("runChild", () => {
  it("accumulates usage and reports this call's tokens, not the session's", async () => {
    const client = fakeClient([messageEnd(100, 50), messageEnd(200, 50)]);
    const counter = { state: { ...emptyBudget(), tokens: 5000, turns: 9 } };
    const result = await runChild(request(client, { counter }));
    expect(result.tokens).toBe(400);
    expect(result.status).toBe("ok");
    expect(result.text).toBe("the digest");
    expect(counter.state.tokens).toBe(5400);
  });

  it("returns the child's summed usage, so the parent can record it (Q85)", async () => {
    const client = fakeClient([messageEnd(100, 50, 0.01), messageEnd(200, 50, 0.02)]);
    const result = await runChild(request(client));
    expect(result.usage?.input).toBe(300);
    expect(result.usage?.output).toBe(100);
    expect(result.usage?.totalTokens).toBe(400);
    expect(result.usage?.cost.total).toBeCloseTo(0.03);
    expect(result.usage?.cost.totalFromProvider).toBe(true);
  });

  it("omits usage when the child reported no message_end", async () => {
    const client = fakeClient([]);
    const result = await runChild(request(client));
    expect(result.usage).toBeUndefined();
  });

  it("reports a model-level error instead of ok (403 does not throw)", async () => {
    const client = fakeClient([]);
    client.messages = [
      { role: "assistant", stopReason: "error", errorMessage: '403: {"message":"Forbidden"}' },
    ];
    const result = await runChild(request(client));
    expect(result.status).toBe("error");
    expect(result.text).toContain("403");
  });

  it("keeps ok when the last assistant message stopped cleanly", async () => {
    const client = fakeClient([]);
    client.messages = [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] }];
    const result = await runChild(request(client));
    expect(result.status).toBe("ok");
  });

  it("reports error when the last message carried only a thinking block (Q114)", async () => {
    // The observed failure: a reviewer ran 8m26s, the model stopped without writing an
    // answer, and `getLastAssistantText()` returned the previous turn's preamble.
    const client = fakeClient([]);
    client.messages = [
      { role: "assistant", stopReason: "stop", content: [{ type: "thinking", thinking: "hmm" }] },
    ];
    const result = await runChild(request(client));
    expect(result.status).toBe("error");
    expect(result.text).toContain("stopped without writing a result");
    // The fragment is kept: the work was paid for.
    expect(result.text).toContain("the digest");
  });

  it("keeps ok when the host reported no content to inspect (Q114)", async () => {
    // `undefined` is the honest answer when there is nothing to look at; claiming a failure
    // the host never described would be the same lie in the other direction.
    const client = fakeClient([]);
    client.messages = [{ role: "assistant", stopReason: "stop" }];
    const result = await runChild(request(client));
    expect(result.status).toBe("ok");
  });

  it("keeps aborted, not error, when a cancelled run also wrote no text (Q114)", async () => {
    const client = fakeClient([]);
    client.messages = [{ role: "assistant", stopReason: "stop", content: [] }];
    const controller = new AbortController();
    controller.abort();
    const result = await runChild(request(client, { signal: controller.signal }));
    expect(result.status).toBe("aborted");
    expect(result.text).toContain("stopped by the caller");
  });

  it("counts the compaction call's usage, so the spend does not reset (Q86)", async () => {
    const compaction = {
      type: "compaction_end",
      aborted: false,
      result: {
        summary: "s",
        firstKeptEntryId: "x",
        tokensBefore: 1_000,
        estimatedTokensAfter: 100,
        usage: {
          input: 500,
          output: 50,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 550,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01, totalFromProvider: true },
        },
      },
    };
    const client = fakeClient([messageEnd(100, 50, 0.01), compaction, messageEnd(100, 50, 0.01)]);
    const result = await runChild(request(client));
    // 150 before + 550 compaction + 150 after: the counter keeps accumulating.
    expect(result.tokens).toBe(850);
    expect(result.usage?.totalTokens).toBe(850);
    expect(result.usage?.cost.total).toBeCloseTo(0.03);
  });

  it("ignores an aborted compaction, which has no usage", async () => {
    const client = fakeClient([
      messageEnd(100, 50, 0.01),
      { type: "compaction_end", aborted: true, result: undefined },
    ]);
    const result = await runChild(request(client));
    expect(result.tokens).toBe(150);
  });

  it("starts and stops the client exactly once", async () => {
    const client = fakeClient([]);
    await runChild(request(client));
    expect(client.startCount).toBe(1);
    expect(client.stopCount).toBe(1);
  });

  it("sends one wrap-up follow-up when the predictive limit fires", async () => {
    // 800 tokens, under the 1000 ceiling but 800 + 1.2*800 = 1760 >= 1000 → predictive wrap-up
    const client = fakeClient([messageEnd(400, 400)]);
    const result = await runChild(request(client));
    expect(client.followUps).toEqual([WRAP_UP_MESSAGE]);
    expect(client.abortCount).toBe(0);
    expect(result.status).toBe("ok");
    expect(result.budgetReason).toContain("predicted");
  });

  it("hard aborts at 100% with no grace turn", async () => {
    // 1200 > 1000 → hard abort immediately, no wrap-up first
    const client = fakeClient([messageEnd(600, 600)]);
    const result = await runChild(request(client));
    expect(client.abortCount).toBe(1);
    expect(result.status).toBe("aborted");
    expect(result.budgetReason).toContain("hard abort at the ceiling");
  });

  it("reports a timeout and aborts", async () => {
    const client = fakeClient([]);
    client.waitForIdle = () => new Promise(() => {});
    const result = await runChild(request(client, { timeoutMs: 10 }));
    expect(result.status).toBe("timeout");
    expect(client.abortCount).toBe(1);
  });

  it("pushes the host's 60 s idle default out of reach (Q76)", async () => {
    // `RpcClient.waitForIdle` defaults to 60 000 ms and rejects when it fires. Leaving the
    // argument out made that default the real ceiling: a child that worked for a minute was
    // reported as an error with its tokens already spent.
    const client = fakeClient([]);
    await runChild(request(client));
    expect(client.idleTimeouts).toEqual([IDLE_WAIT_MAX_MS]);
    expect(IDLE_WAIT_MAX_MS).toBeGreaterThan(60_000);
  });

  it("keeps the session file when the wait rejects, so resume still works (Q27)", async () => {
    const client = fakeClient([]);
    client.waitForIdle = async () => {
      throw new Error("Timeout waiting for agent to become idle.");
    };
    const result = await runChild(request(client));
    expect(result.status).toBe("error");
    expect(result.sessionFile).toBe("/s.jsonl");
    expect(client.stopCount).toBe(1);
  });

  it("stops the child when the caller aborts (Q76)", async () => {
    const client = fakeClient([]);
    client.waitForIdle = () => new Promise(() => {});
    const controller = new AbortController();
    const running = runChild(request(client, { signal: controller.signal }));
    await new Promise((resolve) => setTimeout(resolve, 5));
    controller.abort();
    const result = await running;
    expect(result.status).toBe("aborted");
    expect(client.abortCount).toBe(1);
    expect(client.stopCount).toBe(1);
    expect(result.sessionFile).toBe("/s.jsonl");
  });

  it("does not spawn a child for an already-aborted caller", async () => {
    const client = fakeClient([]);
    const controller = new AbortController();
    controller.abort();
    const result = await runChild(request(client, { signal: controller.signal }));
    expect(result.status).toBe("aborted");
    expect(client.startCount).toBe(0);
    expect(client.abortCount).toBe(0);
    expect(client.stopCount).toBe(1);
    expect(result.sessionFile).toBeUndefined();
    expect(result.text).toBe("stopped by the caller before the agent finished");
  });

  it("reports a start failure as an error and still stops the client", async () => {
    const client = fakeClient([]);
    client.start = async () => {
      throw new Error("spawn failed");
    };
    const result = await runChild(request(client));
    expect(result.status).toBe("error");
    expect(result.text).toBe("spawn failed");
    expect(client.stopCount).toBe(1);
  });

  it("survives a stop failure without masking the outcome", async () => {
    const client = fakeClient([]);
    client.stop = async () => {
      throw new Error("already gone");
    };
    const result = await runChild(request(client));
    expect(result.status).toBe("ok");
  });

  it("counts the session ceiling as well as the call ceiling", async () => {
    const client = fakeClient([messageEnd(600, 600)]);
    const counter = { state: { ...emptyBudget(), tokens: 999_900 } };
    const result = await runChild(
      request(client, {
        counter,
        callLimits: { maxTokens: 1_000_000 },
        sessionLimits: { maxTokens: 1_000_000 },
      }),
    );
    expect(client.abortCount).toBe(1);
    expect(result.status).toBe("aborted");
    expect(result.budgetReason).toContain("tokens 1001100 > maxTokens 1000000");
  });

  it("passes skill pointers ahead of the task", async () => {
    const client = fakeClient([]);
    await runChild(request(client, { skillPointers: ["read /s before starting"] }));
    expect(client.prompts[0]).toBe("read /s before starting\n\ndo it");
  });
});

describe("runChild: resume (Q65)", () => {
  it("reopens the saved session before prompting", async () => {
    const client = fakeClient([]);
    await runChild(request(client, { resume: "/sessions/old.jsonl" }));
    expect(client.switches).toEqual(["/sessions/old.jsonl"]);
    expect(client.prompts).toEqual(["do it"]);
  });

  it("does not switch when no resume path is given", async () => {
    const client = fakeClient([]);
    await runChild(request(client));
    expect(client.switches).toEqual([]);
  });
});

describe("buildArgs: the extensions field is enforced (Q45)", () => {
  it("passes -ne when the agent inherits no extensions", () => {
    expect(buildArgs(agent({ extensions: false }))).toContain("-ne");
  });

  it("does not pass -ne when the agent inherits extensions", () => {
    expect(buildArgs(agent({ extensions: true }))).not.toContain("-ne");
  });

  it("keeps the explicit extension alongside -ne, so the child loads exactly one copy", () => {
    const args = buildArgs(agent({ extensions: false }), "/pkg/index.ts");
    expect(args).toContain("-ne");
    expect(args).toContain("--extension");
    expect(args).toContain("/pkg/index.ts");
  });

  it("passes -ne for a checkout entry even when the agent inherits extensions (Q88)", () => {
    const args = buildArgs(agent({ extensions: true }), "/work/pi-agent-brief/index.ts", undefined, true);
    expect(args).toContain("-ne");
    expect(args).toContain("--extension");
  });
});

describe("the shipped worker's denylist reaches the child CLI (Q113)", () => {
  it("emits --exclude-tools agent,agent-result from the parsed frontmatter", () => {
    // The frontmatter test in `tests/agents.test.ts` proves the field parses; this proves it
    // becomes the flag the host reads, without needing a live child spawn.
    const repoRoot = fileURLToPath(new URL("..", import.meta.url));
    const path = join(repoRoot, "agents", "worker.md");
    const parsed = parseAgentFile(path, readFileSync(path, "utf-8"), "package");
    if ("error" in parsed) throw new Error(`worker failed to load: ${parsed.error}`);

    const args = buildArgs(parsed.agent);
    const index = args.indexOf("--exclude-tools");
    expect(index).toBeGreaterThanOrEqual(0);
    expect(args[index + 1]).toBe("agent,agent-result");
  });
});

describe("isCheckoutEntry (Q88)", () => {
  it("treats a path under the agent dir as discovered", () => {
    expect(
      isCheckoutEntry(
        "/home/u/.pi/agent/npm/node_modules/pi-agent-brief/index.ts",
        "/home/u/.pi/agent",
        "/project",
      ),
    ).toBe(false);
  });

  it("treats a path under .pi/extensions as discovered", () => {
    expect(
      isCheckoutEntry("/project/.pi/extensions/pi-agent-brief/index.ts", "/home/u/.pi/agent", "/project"),
    ).toBe(false);
  });

  it("treats a checkout path as not discovered", () => {
    expect(isCheckoutEntry("/work/pi-agent-brief/index.ts", "/home/u/.pi/agent", "/work/pi-agent-brief")).toBe(
      true,
    );
  });
});

describe("wrapWithSandboxArgv (pi-confinement-core integration)", () => {
  it("returns undefined at the default none level when nothing is configured", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-agent-brief-sandbox-"));
    scratch.push(dir);
    // No .pi/sandbox.json → DEFAULT_POLICY level "none", no wrap needed.
    const result = await wrapWithSandboxArgv("node", ["cli.js"], dir, { FOO: "bar" });
    expect(result).toBeUndefined();
  });

  it("wraps at policy level and returns argv, env and describe", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-agent-brief-sandbox-"));
    scratch.push(dir);
    mkdirSync(join(dir, ".pi"), { recursive: true });
    writeFileSync(join(dir, ".pi", "sandbox.json"), JSON.stringify({ level: "policy" }), "utf-8");
    const result = await wrapWithSandboxArgv("node", ["cli.js"], dir, { FOO: "bar" });
    expect(result).toBeDefined();
    expect(result!.describe).toBe("policy");
    // argv[0] is the command, argv.slice(1) are the args — passed straight to RpcClient.
    expect(result!.argv[0]).toBe("node");
    expect(result!.argv.slice(1)).toEqual(["cli.js"]);
    // Env is passed through (scrubbed of denyEnv, with policy overrides applied on top).
    expect(result!.env.FOO).toBe("bar");
  });

  it("rejects a command not allowed by the policy", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-agent-brief-sandbox-"));
    scratch.push(dir);
    mkdirSync(join(dir, ".pi"), { recursive: true });
    writeFileSync(
      join(dir, ".pi", "sandbox.json"),
      JSON.stringify({ level: "policy", allowedCommands: ["read *"] }),
      "utf-8",
    );
    await expect(wrapWithSandboxArgv("node", ["cli.js"], dir, {})).rejects.toThrow(
      /command not allowed by policy/,
    );
  });

  it("passes env overrides from the policy on top of the inherited env", async () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-agent-brief-sandbox-"));
    scratch.push(dir);
    mkdirSync(join(dir, ".pi"), { recursive: true });
    writeFileSync(
      join(dir, ".pi", "sandbox.json"),
      JSON.stringify({ level: "policy", env: { POLICY_VAR: "policy-value" } }),
      "utf-8",
    );
    const result = await wrapWithSandboxArgv("node", ["cli.js"], dir, { FOO: "bar" });
    expect(result!.describe).toBe("policy");
    expect(result!.env.FOO).toBe("bar");
    expect(result!.env.POLICY_VAR).toBe("policy-value");
  });
});
