#!/usr/bin/env node
/**
 * tests/harness.mjs — headless dispatch scenarios against a fake `RpcClient`.
 *
 * The twenty-eight scenarios below. This is the house pattern: no test framework, no timers
 * without work, one process, a results table, and a non-zero exit on the first failure.
 *
 * Run with `npm run test:harness`.
 */

import { evaluatePermission } from "../src/permissions.ts";
import { appendBudget, restoreBudget } from "../src/records.ts";
import { runChild } from "../src/runner.ts";
import { planSkills } from "../src/skills.ts";
import { MAX_CONCURRENT, MAX_STEPS, executePlan, normalizeToolArgs, planBrief } from "../src/tool.ts";

// ---------------------------------------------------------------- fake RpcClient

function messageEnd(input, output, cost) {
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

/**
 * A fake child. `state` is the observable side: what was prompted, what was followed up,
 * how often it was aborted, and how many were in flight at once.
 */
function fakeClient(options = {}) {
  const {
    events = [],
    text = "digest",
    sessionFile = "/sessions/child.jsonl",
    hang = false,
    failStart = false,
    delayMs = 0,
    onPrompt,
    // Shared across every fake in a scenario: a per-client counter can never show overlap.
    tracker = { inFlight: 0, peak: 0 },
  } = options;

  const listeners = [];
  const state = {
    prompts: [],
    followUps: [],
    aborts: 0,
    starts: 0,
    stops: 0,
    switches: [],
    /** Every argument `waitForIdle` was called with (Q76). */
    idleTimeouts: [],
  };

  const client = {
    async start() {
      state.starts += 1;
      tracker.inFlight += 1;
      tracker.peak = Math.max(tracker.peak, tracker.inFlight);
      if (failStart) throw new Error("spawn failed");
    },
    async stop() {
      state.stops += 1;
      tracker.inFlight -= 1;
    },
    onEvent(listener) {
      listeners.push(listener);
      return () => {};
    },
    getStderr: () => "",
    async prompt(message) {
      state.prompts.push(message);
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      for (const event of events) for (const listener of listeners) listener(event);
      if (onPrompt !== undefined) onPrompt(message);
    },
    async followUp(message) {
      state.followUps.push(message);
    },
    async abort() {
      state.aborts += 1;
    },
    async waitForIdle(timeout = 60000) {
      state.idleTimeouts.push(timeout);
      if (!hang) return;
      // Model the host: its default is 60 s and it *rejects* when it fires, which is what
      // turned every child that worked for a minute into an `error` (Q76).
      if (timeout < 2_147_483_647) {
        throw new Error("Timeout waiting for agent to become idle. Stderr: ");
      }
      return new Promise(() => {});
    },
    async getSessionStats() {
      return { sessionFile, tokens: { total: 0 }, cost: 0, contextUsage: { percent: 10 } };
    },
    async getLastAssistantText() {
      return text;
    },
    async switchSession(path) {
      state.switches.push(path);
    },
  };

  return { client, state };
}

function agent(name, extra = {}) {
  return {
    name,
    description: `${name} agent`,
    promptMode: "replace",
    extensions: true,
    skills: true,
    systemPrompt: "",
    source: "project",
    filePath: `/agents/${name}.md`,
    ...extra,
  };
}

function skill(name, manual = false) {
  return {
    name,
    description: `${name} skill`,
    filePath: `/skills/${name}/SKILL.md`,
    baseDir: `/skills/${name}`,
    sourceInfo: { source: "harness" },
    disableModelInvocation: manual,
  };
}

/** Build dispatch deps. `clients` is a queue of fakes, one per step. */
function deps({ agents = [agent("worker")], clients = [], sessionLimits = { maxTokens: 1_000_000 }, skillPointers = () => [], maxConcurrent, signal, runChildOverride, clientModels, sessionCounter, noSkills, createClient } = {}) {
  let index = 0;
  return {
    cwd: "/project",
    sessionLimits,
    ...(sessionCounter === undefined ? {} : { sessionCounter }),
    ...(noSkills === undefined ? {} : { noSkills }),
    ...(maxConcurrent === undefined ? {} : { maxConcurrent }),
    ...(signal === undefined ? {} : { signal }),
    resolveAgent: (name) => agents.find((entry) => entry.name === name),
    skillPointers,
    createClient: createClient ?? ((_agent, model) => {
      if (clientModels) clientModels.push(model);
      const next = clients[index] ?? fakeClient();
      index += 1;
      return { client: next.client };
    }),
    runChild: runChildOverride ?? runChild,
    now: () => 0,
  };
}

// ---------------------------------------------------------------- assertions

class Failure extends Error {}

function assert(condition, message) {
  if (!condition) throw new Failure(message);
}

function equal(actual, expected, what) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Failure(`${what}: expected ${e}, got ${a}`);
}

function includes(haystack, needle, what) {
  if (typeof haystack !== "string" || !haystack.includes(needle)) {
    throw new Failure(`${what}: expected to contain ${JSON.stringify(needle)}, got ${JSON.stringify(haystack)}`);
  }
}

// ---------------------------------------------------------------- scenarios

const scenarios = [];
function scenario(name, run) {
  scenarios.push({ name, run });
}

scenario("single", async () => {
  const { client, state } = fakeClient({ events: [messageEnd(100, 50, 0.01)], text: "one digest" });
  const planned = planBrief({ agent: "worker", task: "do one thing" });
  assert("plan" in planned, "planBrief rejected a valid single call");

  const result = await executePlan(planned.plan, deps({ clients: [{ client, state }] }));
  equal(result.outcomes.length, 1, "outcome count");
  equal(result.outcomes[0].status, "ok", "status");
  equal(result.outcomes[0].text, "one digest", "text");
  equal(result.outcomes[0].tokens, 150, "tokens");
  assert(typeof result.outcomes[0].durationMs === "number", "durationMs is a number (Q107)");
  equal(state.prompts, ["do one thing"], "prompt");
  equal(state.starts, 1, "starts");
  equal(state.stops, 1, "stops");
});

scenario("parallel", async () => {
  const clients = [0, 1, 2].map((n) => fakeClient({ text: `digest ${n}` }));
  const planned = planBrief({ tasks: [{ task: "a" }, { task: "b" }, { task: "c" }] });
  assert("plan" in planned, "planBrief rejected a valid tasks call");

  const result = await executePlan(planned.plan, deps({ clients }));
  equal(result.outcomes.map((o) => o.text), ["digest 0", "digest 1", "digest 2"], "order");
  equal(clients.map((c) => c.state.starts), [1, 1, 1], "each child started once");
});

scenario("chain", async () => {
  const clients = [fakeClient({ text: "step one output" }), fakeClient({ text: "step two output" })];
  const planned = planBrief({ chain: [{ task: "first" }, { task: "second" }] });
  assert("plan" in planned, "planBrief rejected a valid chain call");

  const result = await executePlan(planned.plan, deps({ clients }));
  equal(result.outcomes.length, 2, "outcome count");
  includes(clients[1].state.prompts[0], "step one output", "second step sees the first output");
  includes(clients[1].state.prompts[0], "second", "second step keeps its own task");
});

scenario("timeout", async () => {
  const { client, state } = fakeClient({ hang: true, sessionFile: "/sessions/timed-out.jsonl" });
  const planned = planBrief({ task: "slow", timeoutMs: 10 });
  assert("plan" in planned, "planBrief rejected a valid timeout call");

  const result = await executePlan(planned.plan, deps({ clients: [{ client, state }] }));
  equal(result.outcomes[0].status, "timeout", "status");
  equal(state.aborts, 1, "aborted once");
  equal(state.stops, 1, "stopped once");
});

scenario("resume", async () => {
  // A timeout must leave a session file behind, or `resume` has nothing to point at (Q27).
  const { client, state } = fakeClient({ hang: true, sessionFile: "/sessions/keep-me.jsonl" });
  const planned = planBrief({ task: "slow", timeoutMs: 10 });
  assert("plan" in planned, "planBrief rejected a valid timeout call");

  const result = await executePlan(planned.plan, deps({ clients: [{ client, state }] }));
  equal(result.outcomes[0].sessionFile, "/sessions/keep-me.jsonl", "session file survives a timeout");
});

scenario("the host's 60 s idle default is out of reach (Q76)", async () => {
  // `RpcClient.waitForIdle` defaults to 60 000 ms and rejects when it fires. Passing no
  // argument made that default the real ceiling: a child that worked for a minute was
  // reported as an error with its tokens already spent and no session file.
  const { client, state } = fakeClient({ text: "a long digest" });
  const planned = planBrief({ task: "take your time" });
  assert("plan" in planned, "planBrief rejected a valid single call");

  const result = await executePlan(planned.plan, deps({ clients: [{ client, state }] }));
  equal(state.idleTimeouts.length, 1, "waitForIdle called once");
  assert(state.idleTimeouts[0] >= 2_147_483_647, `waitForIdle got ${state.idleTimeouts[0]}, expected the host default to be pushed out of reach`);
  equal(result.outcomes[0].status, "ok", "status");
});

scenario("caller abort stops the child and the chain (Q76)", async () => {
  // With no wall-clock ceiling by default, the caller's abort is the stop. It must reach the
  // child and it must stop the chain from starting the next step.
  const controller = new AbortController();
  const first = fakeClient({ text: "step one", onPrompt: () => controller.abort() });
  const second = fakeClient({ text: "step two" });
  const planned = planBrief({ chain: [{ task: "first" }, { task: "second" }] });
  assert("plan" in planned, "planBrief rejected a valid chain call");

  const result = await executePlan(
    planned.plan,
    deps({ clients: [{ client: first.client, state: first.state }, { client: second.client, state: second.state }], signal: controller.signal }),
  );
  equal(result.outcomes.length, 1, "only the first step ran");
  equal(result.outcomes[0].status, "aborted", "status");
  equal(first.state.aborts, 1, "the child was aborted");
  equal(first.state.stops, 1, "the child was stopped");
  equal(second.state.starts, 0, "the second child never started");
});

scenario("permission denial", async () => {
  const rules = [
    { action: "*", resource: "*", effect: "deny" },
    { action: "read", resource: "src/**", effect: "allow" },
  ];
  const allowed = evaluatePermission(rules, { action: "read", resource: "src/a.ts", kind: "path", cwd: "/project" });
  const denied = evaluatePermission(rules, { action: "read", resource: "/etc/passwd", kind: "path", cwd: "/project" });
  const command = evaluatePermission(rules, { action: "bash", resource: "git status", kind: "command", cwd: "/project" });

  equal(allowed.effect, "allow", "src/a.ts is allowed");
  equal(denied.effect, "deny", "/etc/passwd is denied");
  equal(command.effect, "deny", "bash is denied by the catch-all");
});

scenario("unknown agent", async () => {
  const planned = planBrief({ agent: "ghost", task: "x" });
  assert("plan" in planned, "planBrief rejected a valid call");

  const result = await executePlan(planned.plan, deps({ agents: [agent("worker")] }));
  equal(result.outcomes[0].status, "error", "status");
  includes(result.outcomes[0].text, 'unknown agent "ghost"', "message");
});

scenario("unknown skill", async () => {
  const plan = planSkills([skill("review")], ["nope"], undefined, "");
  equal(plan.missing, ["nope"], "missing");
  equal(plan.armed, [], "armed");
});

scenario("manual skill without a mention", async () => {
  const available = [skill("sec-audit", true)];
  const silent = planSkills(available, ["sec-audit"], undefined, "just review it");
  const mentioned = planSkills(available, ["sec-audit"], undefined, "please run sec-audit");

  equal(silent.unmentioned, ["sec-audit"], "unmentioned");
  equal(silent.pointers, [], "nothing injected for an unmentioned manual skill");
  equal(mentioned.armed, ["sec-audit"], "armed once mentioned");
});

scenario("skills: false disables the loader", async () => {
  const seen = [];
  const h = deps({
    agents: [agent("worker", { skills: false })],
    noSkills: (entry, callSkills) =>
      entry.skills === false && (callSkills === undefined || callSkills.length === 0),
    createClient: (_agent, _model, noSkills) => {
      seen.push(noSkills);
      return { client: fakeClient().client };
    },
  });
  const planned = planBrief({ task: "t" });
  assert("plan" in planned, "planBrief rejected a valid call");
  await executePlan(planned.plan, h);
  equal(JSON.stringify(seen), JSON.stringify([true]), "noSkills forwarded to createClient");
});

scenario("empty tasks[]", async () => {
  const planned = planBrief({ tasks: [] });
  assert("error" in planned, "planBrief accepted an empty tasks[]");
  equal(planned.error, '"tasks" must not be empty', "message");
});

scenario("JSON-string tasks[] survives prepareArguments and dispatches (Q109)", async () => {
  // The real dispatch path: prepareArguments repairs the JSON string, planBrief validates,
  // executePlan runs the children. A model that emits `tasks` as a JSON string should not
  // see `tasks.0: expected object, got string`.
  const { client, state } = fakeClient({ text: "digest" });
  const raw = { tasks: '[{"task":"read src"}]' };
  const repaired = normalizeToolArgs(raw);
  const planned = planBrief(repaired);
  assert("plan" in planned, `planBrief rejected repaired tasks: ${JSON.stringify(planned)}`);
  equal(planned.plan.mode, "tasks", "mode");
  equal(planned.plan.steps[0].task, "read src", "task");

  const result = await executePlan(planned.plan, deps({ clients: [{ client, state }] }));
  equal(result.outcomes.length, 1, "outcome count");
  equal(result.outcomes[0].status, "ok", "status");
  equal(state.prompts, ["read src"], "prompt");
});

scenario("bare task texts in a JSON string are repaired and dispatch (Q116)", async () => {
  // A model that emits `["read src","check types"]` instead of `[{task:"read src"},...]`
  // should still get two children, not a validation error.
  const clients = [fakeClient({ text: "one" }), fakeClient({ text: "two" })];
  const raw = { tasks: '["read src","check types"]' };
  const repaired = normalizeToolArgs(raw);
  const planned = planBrief(repaired);
  assert("plan" in planned, `planBrief rejected repaired tasks: ${JSON.stringify(planned)}`);
  equal(planned.plan.mode, "tasks", "mode");
  equal(planned.plan.steps.length, 2, "step count");
  equal(planned.plan.steps[0].task, "read src", "step 0 task");
  equal(planned.plan.steps[1].task, "check types", "step 1 task");

  const result = await executePlan(planned.plan, deps({ clients }));
  equal(result.outcomes.length, 2, "outcome count");
  equal(result.outcomes.map((o) => o.text), ["one", "two"], "order");
  equal(clients[0].state.prompts, ["read src"], "prompt 0");
  equal(clients[1].state.prompts, ["check types"], "prompt 1");
});

scenario("malformed JSON-string tasks[] is rejected by validation (Q116)", async () => {
  // A string that does not parse to an array is left alone by normalizeToolArgs, so
  // planBrief reports `tasks: expected array, got string` — a message that names the
  // field and the expected type, not an index into the string.
  const raw = { tasks: "[{task: 'x'}]" };
  const repaired = normalizeToolArgs(raw);
  equal(repaired, raw, "malformed string is not repaired");
  const planned = planBrief(repaired);
  assert("error" in planned, "planBrief accepted a malformed JSON-string tasks");
  equal(planned.error, '"tasks" must be an array', "message");
});

scenario("concurrency ceiling", async () => {
  const tracker = { inFlight: 0, peak: 0 };
  const reader = agent("worker", { tools: ["read", "glob", "grep", "ls"] });
  const clients = Array.from({ length: MAX_STEPS }, () => fakeClient({ delayMs: 5, tracker }));
  const planned = planBrief({ tasks: Array.from({ length: MAX_STEPS }, (_, i) => ({ task: `t${i}` })) });
  assert("plan" in planned, "planBrief rejected a valid tasks call");

  const result = await executePlan(planned.plan, deps({ agents: [reader], clients }));
  equal(result.outcomes.length, MAX_STEPS, "every step ran");
  assert(tracker.peak <= MAX_CONCURRENT, `peak concurrency ${tracker.peak} exceeded ${MAX_CONCURRENT}`);
  assert(tracker.peak > 1, `peak concurrency ${tracker.peak} never overlapped, so the pool is not parallel`);
  equal(tracker.inFlight, 0, "every child was stopped");
});

scenario("configurable concurrency", async () => {
  // `maxConcurrent` (Q10=b, Q21=d): the pool respects the configured limit, not the constant.
  const tracker = { inFlight: 0, peak: 0 };
  // Use "worker" as the agent name since tasks default to "worker"
  const worker = agent("worker", { tools: ["read", "glob", "grep", "ls"] });
  const clients = Array.from({ length: MAX_STEPS }, () => fakeClient({ delayMs: 5, tracker }));
  const planned = planBrief({ tasks: Array.from({ length: MAX_STEPS }, (_, i) => ({ task: `t${i}` })) });
  assert("plan" in planned, "planBrief rejected a valid tasks call");

  const result = await executePlan(planned.plan, deps({ agents: [worker], clients, maxConcurrent: 2 }));
  equal(result.outcomes.length, MAX_STEPS, "every step ran");
  assert(tracker.peak <= 2, `peak concurrency ${tracker.peak} exceeded the configured 2`);
  assert(tracker.peak > 1, `peak concurrency ${tracker.peak} did not reach the configured 2`);
  equal(tracker.inFlight, 0, "every child was stopped");
});

scenario("budget exhaustion", async () => {
  // The session ceiling is above the child fixed cost (2 500), so the step starts; the
  // child then overshoots it, wraps up once and aborts on the grace turn (Q70).
  const { client, state } = fakeClient({
    events: [messageEnd(1000, 1000), messageEnd(1000, 1000), messageEnd(1000, 1000)],
  });
  const planned = planBrief({ task: "spend it all" });
  assert("plan" in planned, "planBrief rejected a valid call");

  const result = await executePlan(
    planned.plan,
    deps({ clients: [{ client, state }], sessionLimits: { maxTokens: 3000 } }),
  );
  equal(result.outcomes[0].status, "aborted", "status");
  equal(state.followUps.length, 1, "one wrap-up");
  equal(state.aborts, 1, "aborted once");
  assert(result.outcomes[0].tokens > 3000, "the child recorded the overshoot");
});

scenario("unlimited by default (Q84)", async () => {
  // No ceiling anywhere: the child runs to completion and the outcome carries Infinity,
  // which the formatter turns into `tokens=N` and `maxTokens: null`.
  const { client, state } = fakeClient({
    events: [messageEnd(10_000_000, 10_000_000), messageEnd(10_000_000, 10_000_000)],
    text: "a huge digest",
  });
  const planned = planBrief({ task: "review the whole project" });
  assert("plan" in planned, "planBrief rejected a valid call");

  const result = await executePlan(
    planned.plan,
    deps({
      clients: [{ client, state }],
      sessionLimits: { maxTokens: Number.POSITIVE_INFINITY },
    }),
  );
  equal(result.outcomes[0].status, "ok", "status");
  equal(result.outcomes[0].maxTokens, Number.POSITIVE_INFINITY, "no ceiling");
  equal(result.outcomes[0].sessionRemaining, undefined, "no headroom figure without a session ceiling");
  equal(state.followUps.length, 0, "no wrap-up");
  equal(state.aborts, 0, "no abort");
  equal(result.outcomes[0].budgetReason, undefined, "no budget reason");
});

scenario("session restore", async () => {
  // A restored over-budget session must refuse to start, not silently reset to zero.
  const spent = { tokens: 2_000_000, cost: 0, costBasis: "billed", turns: 5, overSinceTurn: 1 };
  const entries = [];
  appendBudget({ appendUsage() {}, appendEntry: (type, data) => entries.push({ type, data }) }, spent);

  const restored = restoreBudget(entries.map((entry) => ({ type: "custom", customType: entry.type, data: entry.data })));
  assert("state" in restored, "restoreBudget rejected a valid record");
  equal(restored.state.tokens, spent.tokens, "restored tokens");

  const { client, state } = fakeClient();
  const planned = planBrief({ task: "should not run" });
  assert("plan" in planned, "planBrief rejected a valid call");

  // The restored budget is 2M tokens, far above any per-child ceiling; use a tiny
  // session ceiling so the step is refused before it starts. The restored state must be
  // handed to executePlan through the shared counter, not re-derived from zero.
  const result = await executePlan(
    planned.plan,
    deps({
      clients: [{ client, state }],
      sessionLimits: { maxTokens: 1000 },
      sessionCounter: { state: restored.state, reserved: 0 },
    }),
  );
  assert(result.refused !== undefined, "an exhausted session was allowed to start");
  includes(result.refused, "session budget exhausted", "refusal message");
  equal(state.starts, 0, "no child was spawned");
  equal(result.sessionState.tokens, spent.tokens, "the restored spend is preserved");
});

scenario("writer serialization", async () => {
  // Two writer steps in tasks[] must not overlap; the mutex serializes them.
  const tracker = { inFlight: 0, peak: 0 };
  const writerAgent = agent("writer", { tools: ["write", "read"] });
  const clients = [
    fakeClient({ delayMs: 5, tracker, text: "writer 1 done" }),
    fakeClient({ delayMs: 5, tracker, text: "writer 2 done" }),
  ];
  const planned = planBrief({ tasks: [{ agent: "writer", task: "a" }, { agent: "writer", task: "b" }] });
  assert("plan" in planned, "planBrief rejected a valid tasks call");

  const result = await executePlan(planned.plan, deps({ agents: [writerAgent], clients }));
  equal(result.outcomes.length, 2, "both writer steps ran");
  assert(tracker.peak <= 1, `writer steps overlapped: peak ${tracker.peak} > 1`);
});

// Non-writers keep full concurrency.
scenario("non-writer concurrency", async () => {
  const tracker = { inFlight: 0, peak: 0 };
  const clients = [
    fakeClient({ delayMs: 5, tracker, text: "reader 1 done" }),
    fakeClient({ delayMs: 5, tracker, text: "reader 2 done" }),
  ];
  const readerAgent = agent("reader", { tools: ["read", "glob"] });
  const planned = planBrief({ tasks: [{ agent: "reader", task: "a" }, { agent: "reader", task: "b" }] });
  assert("plan" in planned, "planBrief rejected a valid tasks call");

  const result = await executePlan(planned.plan, deps({ agents: [readerAgent], clients }));
  equal(result.outcomes.length, 2, "both reader steps ran");
  assert(tracker.peak > 1, `reader steps did not overlap: peak ${tracker.peak}`);
});

scenario("writes: false restores concurrency (Q62)", async () => {
  // A worker is a writer by default, so two workers serialize. An explicit
  // `writes: false` opts the step out and restores concurrency.
  const tracker = { inFlight: 0, peak: 0 };
  const clients = [
    fakeClient({ delayMs: 5, tracker, text: "a done" }),
    fakeClient({ delayMs: 5, tracker, text: "b done" }),
  ];
  const planned = planBrief({
    tasks: [
      { agent: "worker", task: "a", writes: false },
      { agent: "worker", task: "b", writes: false },
    ],
  });
  assert("plan" in planned, "planBrief rejected a valid tasks call");

  const result = await executePlan(planned.plan, deps({ clients }));
  equal(result.outcomes.length, 2, "both steps ran");
  assert(tracker.peak > 1, `writes: false did not restore concurrency: peak ${tracker.peak}`);
});

scenario("per-step model (Q95)", async () => {
  // A step's `model` wins over the call-level `model`; a step without one inherits the
  // call-level value. Steps run concurrently, so compare the recorded set.
  const models = [];
  const clients = [fakeClient({ text: "a" }), fakeClient({ text: "b" })];
  const h = deps({ clients, clientModels: models });
  const planned = planBrief({
    model: "call/model",
    tasks: [
      { agent: "worker", task: "a", label: "a", model: "step/model" },
      { agent: "worker", task: "b", label: "b" },
    ],
  });
  assert("plan" in planned, "planBrief rejected a valid tasks call with per-step model");

  await executePlan(planned.plan, h);
  equal(models.slice().sort().join(","), "call/model,step/model", "step model wins, call model fills the rest");
});

scenario("per-step skills (Q67)", async () => {
  // A step-level `skills` list is unioned with the call-level list and passed to
  // `skillPointers`. Steps run concurrently, so we record every call.
  const calls = [];
  const h = deps({
    agents: [agent("worker")],
    skillPointers: (_agent, skills) => {
      calls.push(skills);
      return [];
    },
  });
  const planned = planBrief({
    tasks: [
      { agent: "worker", task: "a", label: "a", skills: ["step-skill"] },
      { agent: "worker", task: "b", label: "b" },
    ],
    skills: ["call-skill"],
  });
  assert("plan" in planned, "planBrief rejected a valid tasks call with per-step skills");

  await executePlan(planned.plan, h);
  const unioned = calls.find((entry) => entry != null && entry.includes("step-skill"));
  equal(JSON.stringify(unioned), JSON.stringify(["call-skill", "step-skill"]), "call + step skills unioned");

  // A second step without its own skills gets only the call-level list.
  calls.length = 0;
  const planned2 = planBrief({
    tasks: [{ agent: "worker", task: "c", label: "c" }],
    skills: ["call-skill"],
  });
  assert("plan" in planned2, "planBrief rejected a valid tasks call");
  await executePlan(planned2.plan, h);
  equal(JSON.stringify(calls[0]), JSON.stringify(["call-skill"]), "only call-level skills when step sets none");
});

scenario("context reaches child (Q68)", async () => {
  // Call-scoped context is prepended to the child prompt before skill pointers and task.
  const { client, state } = fakeClient({ text: "digest" });
  const planned = planBrief({
    task: "do it",
    context: "scope: auth\ncheck: git log",
    skills: ["review"],
  });
  assert("plan" in planned, "planBrief rejected a valid call with context");

  const result = await executePlan(planned.plan, deps({ clients: [{ client, state }] }));
  equal(result.outcomes[0].status, "ok", "status");
  const prompt = state.prompts[0];
  includes(prompt, "scope: auth", "context present");
  includes(prompt, "check: git log", "context present");
  includes(prompt, "do it", "task present");
});

scenario("progress callback (Q63)", async () => {
  // Each completed step is reported before the call returns.
  const seen = [];
  const clients = [fakeClient({ text: "one" }), fakeClient({ text: "two" })];
  const planned = planBrief({ tasks: [{ task: "a" }, { task: "b" }] });
  assert("plan" in planned, "planBrief rejected a valid tasks call");

  const base = deps({ clients });
  const result = await executePlan(planned.plan, {
    ...base,
    onStep: (outcome, index, total) => seen.push({ label: outcome.label, index, total }),
  });
  equal(result.outcomes.length, 2, "both steps ran");
  equal(seen.length, 2, "one callback per step");
  equal(seen.map((entry) => entry.total), [2, 2], "total is the step count");
});

scenario("resume a saved session (Q65)", async () => {
  // A resume path reopens the saved session before the prompt.
  const { client, state } = fakeClient({ sessionFile: "/sessions/old.jsonl" });
  const planned = planBrief({ task: "continue", resume: "/sessions/old.jsonl" });
  assert("plan" in planned, "planBrief rejected a valid resume call");

  const result = await executePlan(planned.plan, deps({ clients: [{ client, state }] }));
  equal(result.outcomes[0].status, "ok", "status");
  equal(state.switches, ["/sessions/old.jsonl"], "switched to the saved session");
  equal(state.prompts, ["continue"], "prompted after switching");
});

scenario("resume a tasks[] step (Q74)", async () => {
  // `resumedStepIndex` names which step the resume path belongs to. Steps before it are
  // skipped; the step at it reopens the session; steps after it start fresh.
  const first = fakeClient({ sessionFile: "/sessions/step-1.jsonl" });
  const second = fakeClient({ sessionFile: "/sessions/step-2.jsonl" });
  const planned = planBrief({
    tasks: [
      { agent: "worker", task: "a", label: "a" },
      { agent: "worker", task: "b", label: "b" },
      { agent: "worker", task: "c", label: "c" },
    ],
    resume: "/sessions/step-1.jsonl",
    resumedStepIndex: 1,
  });
  assert("plan" in planned, "planBrief rejected a valid tasks resume call");

  const result = await executePlan(
    planned.plan,
    deps({ clients: [{ client: first.client, state: first.state }, { client: second.client, state: second.state }] }),
  );
  equal(result.outcomes.map((entry) => entry.label), ["b", "c"], "step 0 skipped, 1 and 2 ran");
  equal(first.state.switches, ["/sessions/step-1.jsonl"], "step 1 reopened its session");
  equal(second.state.switches, [], "step 2 started fresh");
});

scenario("per-child budget isolation (Q78)", async () => {
  // Each step reserves only CHILD_FIXED_COST_TOKENS (2 500) from the session budget,
  // so 4 concurrent steps can all start with only 10 000 reserved. Each child is
  // independently capped at its own callLimits.maxTokens by runChild.
  const starts = [];
  const h = deps({
    agents: [agent("worker")],
    sessionLimits: { maxTokens: 200_000 },
    runChildOverride: async (request) => {
      starts.push(request.callLimits.maxTokens);
      return { status: "ok", text: "done", tokens: 150_000, cost: 0, contextPercent: 5, sessionFile: "/s.jsonl", stderr: "" };
    },
  });
  const planned = planBrief({
    // Per-step ceilings (set on each task; call-level ceilings are also accepted and
    // layer as step > call > agent > global, Q78/Q102). Each child gets its own 150k ceiling.
    tasks: Array.from({ length: 4 }, (_, i) => ({ agent: "worker", task: `t${i}`, label: `t${i}`, maxTokens: 150_000 })),
  });
  assert("plan" in planned, "planBrief rejected a valid tasks call");

  const result = await executePlan(planned.plan, h);
  assert(result.refused === undefined, "no step should be refused: reservation is only 2 500 each");
  equal(starts.length, 4, "all 4 children start");
  for (const maxTokens of starts) {
    equal(maxTokens, 150_000, "each child gets its own 150k ceiling");
  }
  assert(result.outcomes.length === 4, "all 4 children reported outcomes");
  for (const outcome of result.outcomes) {
    assert(outcome.tokens > 0, "each child spent tokens on its own counter");
  }
});

// ---------------------------------------------------------------- runner

const results = [];
let failed = 0;

for (const { name, run } of scenarios) {
  try {
    await run();
    results.push({ name, ok: true, detail: "" });
  } catch (error) {
    failed += 1;
    const detail = error instanceof Failure ? error.message : `${error?.name ?? "Error"}: ${error?.message ?? error}`;
    results.push({ name, ok: false, detail });
  }
}

console.log("\n--- Results ---");
for (const { name, ok, detail } of results) {
  console.log(`${ok ? "  PASS" : "  FAIL"} ${name}${detail ? ` - ${detail}` : ""}`);
}
console.log(`\n${results.filter((r) => r.ok).length}/${results.length} scenarios passed`);

if (failed > 0) process.exit(1);
