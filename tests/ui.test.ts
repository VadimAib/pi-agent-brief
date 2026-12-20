/**
 * ui.test.ts — the text builders. The `Component` wrappers are not tested: a TUI component
 * cannot be asserted on without a terminal, and they are three lines each.
 */

import { describe, expect, it } from "vitest";
import type { AgentConfig } from "../src/agents.ts";
import { agentsListing, buildCatalog, createConversationStore, renderCallText, renderResultText, renderStepEntryText, stepPreview, usageReport, type BriefDetails, type StepEntry } from "../src/ui.ts";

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
    sessionRemaining: 588000,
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

  it("names the steps and marks the ones that will be serialized", () => {
    expect(renderCallText({ tasks: [{}, {}] })).toBe(
      "brief tasks 2: worker-1*, worker-2* (* = serialized)",
    );
    expect(renderCallText({ chain: [{}] })).toBe("brief chain 1: worker-1");
  });

  it("uses the step label, then the agent name, then the default", () => {
    expect(
      renderCallText({ tasks: [{ label: "doc-audit" }, { agent: "scout" }, {}] }),
    ).toBe("brief tasks 3: doc-audit*, scout-2*, worker-3* (* = serialized)");
  });

  it("does not mark a step that will run in parallel", () => {
    const isWriter = (name: string) => name === "worker";
    expect(
      renderCallText({ tasks: [{ agent: "scout" }, { agent: "worker" }] }, isWriter),
    ).toBe("brief tasks 2: scout-1, worker-2* (* = serialized)");
    expect(renderCallText({ tasks: [{ agent: "scout" }] }, isWriter)).toBe(
      "brief tasks 1: scout-1",
    );
  });

  it("lets an explicit writes flag override the agent", () => {
    const isWriter = () => true;
    expect(renderCallText({ tasks: [{ writes: false }] }, isWriter)).toBe("brief tasks 1: worker-1");
    expect(renderCallText({ tasks: [{ writes: true }] }, () => false)).toBe(
      "brief tasks 1: worker-1* (* = serialized)",
    );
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
      "[scout ok tokens=12400/150000 left=588000 cost=$0.0123 ctx=8% session=/s.jsonl]",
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

describe("buildCatalog (Q75)", () => {
  it("returns an empty string when there are no agents", () => {
    expect(buildCatalog([])).toBe("");
  });

  it("lists each agent with its tools and default skills", () => {
    const catalog = buildCatalog([
      { ...agent("reviewer"), tools: ["read", "glob"], skills: ["review-checklist"] },
      { ...agent("worker"), skills: true },
    ]);
    expect(catalog).toContain("Agents (pass to brief({agent: ...})):");
    expect(catalog).toContain("reviewer  reviewer does things; tools: read, glob; default skills: review-checklist");
    expect(catalog).toContain("worker    worker does things; tools: all tools");
    expect(catalog).toContain("Skills listed in <skills> can be armed for a child via brief({skills: [...]}).");
  });

  it("does not print a default-skills clause when the agent has none", () => {
    const catalog = buildCatalog([{ ...agent("scout"), tools: ["read"], skills: false }]);
    expect(catalog).not.toContain("default skills");
  });

  it("strips a trailing period from the description before appending tools", () => {
    const catalog = buildCatalog([
      { ...agent("reviewer"), description: "Review code and outputs.", tools: ["read"] },
    ]);
    expect(catalog).toContain("reviewer  Review code and outputs; tools: read");
    expect(catalog).not.toContain("outputs.;");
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

describe("renderCallText: empty tasks", () => {
  it("does not leave a dangling colon", () => {
    expect(renderCallText({ tasks: [] })).toBe("brief tasks 0");
  });
});

describe("usageReport (Q71)", () => {
  const session = { tokens: 412_000, maxTokens: 1_000_000, cost: 0.0123 };

  it("names the headroom and the per-label spend", () => {
    const text = usageReport(
      {
        runs: 2,
        tokens: 350,
        cost: 0.035,
        byLabel: [
          { label: "scout", runs: 2, tokens: 300, cost: 0.03, lastStatus: "ok", lastAt: 0 },
          { label: "worker", runs: 1, tokens: 50, cost: 0.005, lastStatus: "timeout", lastAt: 0 },
        ],
      },
      session,
    );
    expect(text).toContain("session 412000/1000000 tokens (588000 left)");
    expect(text).toContain("scout");
    expect(text).toContain("timeout");
    expect(text).toContain("total");
  });

  it("says so when nothing ran", () => {
    const text = usageReport({ runs: 0, tokens: 0, cost: 0, byLabel: [] }, session);
    expect(text).toContain("no runs recorded");
  });

  it("shows the USD ceiling only when one is set", () => {
    const withCeiling = usageReport(
      { runs: 0, tokens: 0, cost: 0, byLabel: [] },
      { ...session, maxCostUsd: 0.5 },
    );
    expect(withCeiling).toContain("of $0.5000");
    expect(usageReport({ runs: 0, tokens: 0, cost: 0, byLabel: [] }, session)).not.toContain(" of $");
  });

  it("says 'no ceiling' when the session is unlimited (Q84)", () => {
    const text = usageReport(
      { runs: 0, tokens: 0, cost: 0, byLabel: [] },
      { tokens: 412_000, maxTokens: Number.POSITIVE_INFINITY, cost: 0.0123 },
    );
    expect(text).toContain("session 412000 tokens (no ceiling)");
  });
});

describe("per-child display block (Q80)", () => {
  function entry(extra: Partial<StepEntry> = {}): StepEntry {
    return {
      label: "docs-review",
      status: "ok",
      tokens: 12_400,
      maxTokens: 150_000,
      cost: 0.0123,
      contextPercent: 8,
      sessionFile: "/sessions/a.jsonl",
      sessionRemaining: 588_000,
      preview: "the digest",
      previewTruncated: false,
      ...extra,
    };
  }

  it("renders one envelope per child, so four steps are four blocks", () => {
    const text = renderStepEntryText(entry(), false);
    expect(text).toBe(
      "[docs-review ok tokens=12400/150000 left=588000 cost=$0.0123 ctx=8% session=/sessions/a.jsonl]",
    );
  });

  it("shows the overshoot and the budget reason", () => {
    const text = renderStepEntryText(
      entry({ status: "aborted", tokens: 14_610, maxTokens: 4_000, budgetReason: "still over after the grace turn" }),
      false,
    );
    expect(text).toContain("tokens=14610/4000 over=+10610");
    expect(text).toContain("[budget] still over after the grace turn");
  });

  it("keeps the preview out of the collapsed view", () => {
    expect(renderStepEntryText(entry(), false)).not.toContain("the digest");
    expect(renderStepEntryText(entry(), true)).toContain("the digest");
  });

  it("says when the preview was cut and where the full digest lives", () => {
    const text = renderStepEntryText(entry({ previewTruncated: true }), true);
    expect(text).toContain("preview truncated");
    expect(text).toContain("tool result");
  });

  it("renders an unlimited child without a ceiling (Q84)", () => {
    const text = renderStepEntryText(entry({ maxTokens: null }), false);
    expect(text).toContain("tokens=12400 ");
    expect(text).not.toContain("tokens=12400/");
    expect(text).not.toContain("over=");
  });

  it("cuts a long digest to the preview size", () => {
    const long = "x".repeat(1_500);
    expect(stepPreview(long)).toEqual({ preview: "x".repeat(1_000), previewTruncated: true });
    expect(stepPreview("short")).toEqual({ preview: "short", previewTruncated: false });
  });
});
