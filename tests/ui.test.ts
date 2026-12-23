/**
 * ui.test.ts — the text builders. The `Component` wrappers are not tested: a TUI component
 * cannot be asserted on without a terminal, and they are three lines each.
 */

import { describe, expect, it } from "vitest";
import type { AgentConfig } from "../src/agents.ts";
import { agentListSuffix, agentsListing, buildCatalog, buildStepEntry, CALL_SHAPES, jobReportText, renderCallText, renderResultText, renderStepEntryText, stepPreview, type StepEntry } from "../src/ui.ts";
import type { BriefDetails, BriefOutcome } from "../src/result.ts";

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
    confinementLevel: null,
    sessionRemaining: 588000,
    truncated: false,
    ...extra,
  };
}

describe("renderCallText", () => {
  it("shows the agent and a task preview", () => {
    expect(renderCallText({ agent: "scout", task: "summarise the auth flow" })).toBe(
      'agent scout "summarise the auth flow"',
    );
  });

  it("defaults to worker", () => {
    expect(renderCallText({ task: "x" })).toBe('agent worker "x"');
  });

  it("names the steps and marks the ones that will be serialized", () => {
    expect(renderCallText({ tasks: [{}, {}] })).toBe(
      "agent tasks 2: worker-1*, worker-2* (* = serialized)",
    );
    expect(renderCallText({ chain: [{}] })).toBe("agent chain 1: worker-1");
  });

  it("uses the step label, then the agent name, then the default", () => {
    expect(
      renderCallText({ tasks: [{ label: "doc-audit" }, { agent: "scout" }, {}] }),
    ).toBe("agent tasks 3: doc-audit*, scout-2*, worker-3* (* = serialized)");
  });

  it("does not mark a step that will run in parallel", () => {
    const isWriter = (name: string) => name === "worker";
    expect(
      renderCallText({ tasks: [{ agent: "scout" }, { agent: "worker" }] }, isWriter),
    ).toBe("agent tasks 2: scout-1, worker-2* (* = serialized)");
    expect(renderCallText({ tasks: [{ agent: "scout" }] }, isWriter)).toBe(
      "agent tasks 1: scout-1",
    );
  });

  it("lets an explicit writes flag override the agent", () => {
    const isWriter = () => true;
    expect(renderCallText({ tasks: [{ writes: false }] }, isWriter)).toBe("agent tasks 1: worker-1");
    expect(renderCallText({ tasks: [{ writes: true }] }, () => false)).toBe(
      "agent tasks 1: worker-1* (* = serialized)",
    );
  });

  it("collapses whitespace and truncates a long task", () => {
    const text = renderCallText({ task: `a\n\n  b   ${"c".repeat(200)}` });
    expect(text).toContain('"a b ');
    expect(text.length).toBeLessThan(110);
    expect(text.endsWith('..."')).toBe(true);
  });

  it("survives malformed arguments, because it renders before validation", () => {
    expect(renderCallText({ agent: 42, task: null })).toBe('agent worker ""');
    expect(renderCallText({})).toBe('agent worker ""');
  });

  it("names a malformed tasks/chain instead of falling back to a plausible single call", () => {
    // The observed failure: a model sends `tasks` as a JSON string, and the single-mode
    // fallback rendered it as `agent worker ""` — a line that hides the defect (Q115).
    expect(renderCallText({ agent: "worker", tasks: '[{"task":"x"}]' })).toBe(
      "agent tasks <malformed: string>",
    );
    expect(renderCallText({ chain: { task: "x" } })).toBe("agent chain <malformed: object>");
    expect(renderCallText({ tasks: null })).toBe("agent tasks <malformed: null>");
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

describe("agentListSuffix", () => {
  it("says no agents when the list is empty", () => {
    expect(agentListSuffix([])).toBe(" No agents are registered yet.");
  });

  it("lists all agents when there are ten or fewer", () => {
    const agents = [
      agent("scout"),
      agent("worker", "global"),
      agent("reviewer"),
    ];
    expect(agentListSuffix(agents)).toBe(
      ' Available agents: "scout", "worker", "reviewer". Use /agents for the full list.',
    );
  });

  it("caps at ten names and reports the rest", () => {
    const agents = Array.from({ length: 12 }, (_, i) => agent(`agent${i}`));
    expect(agentListSuffix(agents)).toContain(' Available agents: "agent0", "agent1", "agent2", "agent3", "agent4", "agent5", "agent6", "agent7", "agent8", "agent9", and 2 more');
    expect(agentListSuffix(agents)).toContain("Use /agents for the full list.");
  });

  it("omits the 'and N more' tail when exactly ten", () => {
    const agents = Array.from({ length: 10 }, (_, i) => agent(`agent${i}`));
    expect(agentListSuffix(agents)).not.toContain("and");
    expect(agentListSuffix(agents)).toContain('"agent9"');
  });
});

describe("buildCatalog (Q75)", () => {
  it("returns an empty string when there are no agents", () => {
    expect(buildCatalog([])).toBe("");
  });

  it("lists each agent with its tools and default skills", () => {
    const catalog = buildCatalog([
      { ...agent("reviewer"), tools: ["read", "glob"], skills: [] },
      { ...agent("worker"), skills: true },
    ]);
    expect(catalog).toContain('Agents (pass a name as agent: "..."):');
    expect(catalog).toContain("reviewer  reviewer does things; tools: read, glob");
    expect(catalog).toContain("worker    worker does things; tools: all tools");
    expect(catalog).toContain('agent({task: "...", skills: ["..."]})');
  });

  it("opens with the call shape, and every shape it shows is a real call (Q115)", () => {
    const catalog = buildCatalog([{ ...agent("worker") }]);
    expect(catalog).toContain("Call shape (exactly one per call):");
    for (const shape of CALL_SHAPES) expect(catalog).toContain(shape);
    // The old header taught `agent({agent: ...})`, which `planBrief` rejects.
    expect(catalog).not.toContain("agent({agent: ...})");
  });

  it("lists skills by name and short description, and forbids reading them here", () => {
    const catalog = buildCatalog(
      [{ ...agent("reviewer"), tools: ["read"] }],
      [
        { name: "review-arch", description: "Review a project's architecture and report findings.", filePath: "/s/review-arch/SKILL.md", baseDir: "/s/review-arch", sourceInfo: {} as never, disableModelInvocation: false },
        { name: "review-docs", description: "Review documentation consistency.", filePath: "/s/review-docs/SKILL.md", baseDir: "/s/review-docs", sourceInfo: {} as never, disableModelInvocation: false },
      ],
    );
    expect(catalog).toContain('Skills (pass names as skills: ["..."] to arm it for a child):');
    expect(catalog).toContain("review-arch  Review a project's architecture and report findings");
    expect(catalog).toContain("review-docs  Review documentation consistency");
    expect(catalog).toContain("do not read its file in this session");
    // The file path must not be printed: the model must not be tempted to read it.
    expect(catalog).not.toContain("/s/review-arch/SKILL.md");
  });

  it("names manual skills separately and never lists them as armable", () => {
    const catalog = buildCatalog(
      [{ ...agent("worker") }],
      [
        { name: "secret-skill", description: "Manual only.", filePath: "/s/secret/SKILL.md", baseDir: "/s/secret", sourceInfo: {} as never, disableModelInvocation: true },
      ],
    );
    expect(catalog).not.toContain("secret-skill  Manual only");
    expect(catalog).toContain("Manual skills (secret-skill) are armable only when the user's message names them.");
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

describe("jobReportText (Q108)", () => {
  it("names the job, its duration and the digest", () => {
    const text = jobReportText({
      jobId: "agent-1",
      status: "completed",
      label: "docs-review",
      durationMs: 12_400,
      content: "[docs-review ok dur=12s tokens=1]",
    });
    expect(text).toBe(
      "agent: job agent-1 (docs-review) finished in 12s (completed)\n\n[docs-review ok dur=12s tokens=1]",
    );
  });

  it("reports a failure with its error", () => {
    const text = jobReportText({ jobId: "agent-2", status: "failed", durationMs: 3_000, error: "boom" });
    expect(text).toBe("agent: job agent-2 failed in 3s: boom");
  });

  it("points at the session when the digest was not retained (Q72)", () => {
    const text = jobReportText({ jobId: "agent-3", status: "completed", sessionFile: "/s.jsonl" });
    expect(text).toContain("digest not retained; session=/s.jsonl");
  });
});

describe("renderCallText: empty tasks", () => {
  it("does not leave a dangling colon", () => {
    expect(renderCallText({ tasks: [] })).toBe("agent tasks 0");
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

  it("prints the elapsed time in the block (Q107)", () => {
    expect(renderStepEntryText(entry({ durationMs: 12_400 }), false)).toContain(
      "ok dur=12s tokens=",
    );
  });

  it("renders nothing when label or status is still unknown (no undefined envelope)", () => {
    expect(renderStepEntryText(entry({ label: undefined }), false)).toBe("");
    expect(renderStepEntryText(entry({ status: undefined }), false)).toBe("");
    expect(renderStepEntryText(entry({ label: undefined, status: undefined }), true)).toBe("");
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

describe("buildStepEntry (Q80)", () => {
  it("maps an outcome to the display block, with a bounded preview", () => {
    const outcome: BriefOutcome = {
      label: "scout-1",
      status: "ok",
      durationMs: 1_200,
      tokens: 500,
      maxTokens: Infinity,
      cost: 0.01,
      contextPercent: 12,
      sessionFile: "/s.jsonl",
      sessionRemaining: 100,
      text: "x".repeat(1_200),
    };
    const entry = buildStepEntry(outcome);
    expect(entry.label).toBe("scout-1");
    expect(entry.maxTokens).toBeNull();
    expect(entry.previewTruncated).toBe(true);
    expect(entry.preview.length).toBe(1_000);
  });
});
