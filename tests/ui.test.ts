/**
 * ui.test.ts — the text builders. The `Component` wrappers are not tested: a TUI component
 * cannot be asserted on without a terminal, and they are three lines each.
 */

import { describe, expect, it } from "vitest";
import type { AgentConfig } from "../src/agents.ts";
import { agentsListing, createConversationStore, renderCallText, renderResultText, type BriefDetails } from "../src/ui.ts";

function agent(name: string, source: "project" | "global" = "project"): AgentConfig {
  return {
    name,
    description: `${name} does things`,
    promptMode: "replace",
    extensions: true,
    skills: true,
    systemPrompt: "",
    source,
    filePath: `/agents/${name}.md`,
  };
}

function details(extra: Partial<BriefDetails> = {}): BriefDetails {
  return {
    label: "scout",
    status: "ok",
    tokens: 12400,
    maxTokens: 150000,
    cost: 0.0123,
    contextPercent: 8,
    sessionFile: "/s.jsonl",
    truncated: false,
    ...extra,
  };
}

describe("renderCallText", () => {
  it("shows the agent and a task preview", () => {
    expect(renderCallText({ agent: "scout", task: "summarise the auth flow" })).toBe(
      'brief scout "summarise the auth flow"',
    );
  });

  it("defaults to worker", () => {
    expect(renderCallText({ task: "x" })).toBe('brief worker "x"');
  });

  it("counts steps for tasks and chain", () => {
    expect(renderCallText({ tasks: [{}, {}] })).toBe("brief tasks 2 steps");
    expect(renderCallText({ chain: [{}] })).toBe("brief chain 1 steps");
  });

  it("collapses whitespace and truncates a long task", () => {
    const text = renderCallText({ task: `a\n\n  b   ${"c".repeat(200)}` });
    expect(text).toContain('"a b ');
    expect(text.length).toBeLessThan(110);
    expect(text.endsWith('..."')).toBe(true);
  });

  it("survives malformed arguments, because it renders before validation", () => {
    expect(renderCallText({ agent: 42, task: null })).toBe('brief worker ""');
    expect(renderCallText({})).toBe('brief worker ""');
  });
});

describe("renderResultText", () => {
  it("shows only the envelope when collapsed", () => {
    expect(renderResultText(details({ text: "the body" }), false)).toBe(
      "[scout ok tokens=12400/150000 cost=$0.0123 ctx=8% session=/s.jsonl]",
    );
  });

  it("adds the body when expanded", () => {
    const text = renderResultText(details({ text: "the body" }), true);
    expect(text).toContain("the body");
    expect(text.split("\n\n")).toHaveLength(2);
  });

  it("marks a truncated result", () => {
    expect(renderResultText(details({ text: "x", truncated: true }), true)).toContain("[truncated]");
  });

  it("adds stderr when expanded", () => {
    expect(renderResultText(details({ stderr: "boom" }), true)).toContain("stderr:\nboom");
  });

  it("says cost=unavailable and marks unknown context and session", () => {
    const text = renderResultText(
      details({ cost: null, contextPercent: null, sessionFile: null }),
      false,
    );
    expect(text).toContain("cost=unavailable");
    expect(text).toContain("ctx=?");
    expect(text).toContain("session=none");
  });
});

describe("agentsListing", () => {
  it("marks a project agent and pads the names", () => {
    const listing = agentsListing([agent("scout"), agent("worker", "global")]);
    expect(listing.split("\n")[0]).toBe("* scout   scout does things");
    expect(listing.split("\n")[1]).toBe("  worker  worker does things");
  });

  it("says how to add one when the list is empty", () => {
    expect(agentsListing([])).toContain(".pi/agents/<name>.md");
  });
});

describe("createConversationStore", () => {
  it("returns the most recent run for a label", () => {
    const store = createConversationStore();
    store.add({ label: "a", text: "first", at: 1 });
    store.add({ label: "a", text: "second", at: 2 });
    expect(store.get("a")?.text).toBe("second");
  });

  it("evicts the oldest once the limit is reached", () => {
    const store = createConversationStore(2);
    store.add({ label: "a", text: "1", at: 1 });
    store.add({ label: "b", text: "2", at: 2 });
    store.add({ label: "c", text: "3", at: 3 });
    expect(store.list().map((run) => run.label)).toEqual(["b", "c"]);
    expect(store.get("a")).toBeUndefined();
  });

  it("returns a copy from list(), so a caller cannot mutate the store", () => {
    const store = createConversationStore();
    store.add({ label: "a", text: "1", at: 1 });
    store.list().push({ label: "b", text: "2", at: 2 });
    expect(store.list()).toHaveLength(1);
  });

  it("clears", () => {
    const store = createConversationStore();
    store.add({ label: "a", text: "1", at: 1 });
    store.clear();
    expect(store.list()).toEqual([]);
  });
});
