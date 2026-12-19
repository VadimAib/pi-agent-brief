/**
 * skills.test.ts — the arming plan and the mention cache. The rules under test are Q12
 * (per-call unions with defaults), Q13/Q14 (a manual skill needs the user's mention) and
 * Q38 (sorted, so the prompt never depends on discovery order).
 */

import { rmSync, mkdtempSync, readFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Skill } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { parseAgentFile } from "../src/agents.ts";
import { createMentionCache, discoverSkills, mentions, planSkills, pointerLine } from "../src/skills.ts";

function skill(name: string, manual = false): Skill {
  return {
    name,
    description: `${name} skill`,
    filePath: `/skills/${name}/SKILL.md`,
    baseDir: `/skills/${name}`,
    sourceInfo: { source: "test" } as never,
    disableModelInvocation: manual,
  };
}

const available = [skill("review"), skill("sec-audit", true), skill("style")];

describe("mentions", () => {
  it("matches a whole word, case-insensitively", () => {
    expect(mentions("please run sec-audit now", "sec-audit")).toBe(true);
    expect(mentions("please run SEC-AUDIT now", "sec-audit")).toBe(true);
    expect(mentions("sec-audit", "sec-audit")).toBe(true);
  });

  it("does not match a substring of a longer word", () => {
    expect(mentions("use the reviewer agent", "review")).toBe(false);
    expect(mentions("pre-review is not review", "review")).toBe(true);
    expect(mentions("sec-audits", "sec-audit")).toBe(false);
  });

  it("returns false for an empty name", () => {
    expect(mentions("anything", "")).toBe(false);
  });
});

describe("planSkills", () => {
  it("arms nothing for skills: true, because the native loader handles it", () => {
    const plan = planSkills(available, true, undefined, "");
    expect(plan.disabled).toBe(false);
    expect(plan.armed).toEqual([]);
    expect(plan.pointers).toEqual([]);
  });

  it("disables the loader for skills: false", () => {
    expect(planSkills(available, false, undefined, "").disabled).toBe(true);
  });

  it("arms an explicit list, sorted", () => {
    const plan = planSkills(available, ["style", "review"], undefined, "");
    expect(plan.armed).toEqual(["review", "style"]);
    expect(plan.pointers).toEqual([
      "read /skills/review/SKILL.md before starting",
      "read /skills/style/SKILL.md before starting",
    ]);
  });

  it("unions the per-call list with the agent list instead of replacing it", () => {
    const plan = planSkills(available, ["review"], ["style"], "");
    expect(plan.armed).toEqual(["review", "style"]);
  });

  it("dedupes a name that appears in both lists", () => {
    expect(planSkills(available, ["review"], ["review"], "").armed).toEqual(["review"]);
  });

  it("lets a per-call list override skills: false", () => {
    const plan = planSkills(available, false, ["review"], "");
    expect(plan.disabled).toBe(false);
    expect(plan.armed).toEqual(["review"]);
  });

  it("reports a name that does not exist", () => {
    const plan = planSkills(available, ["nope"], undefined, "");
    expect(plan.missing).toEqual(["nope"]);
    expect(plan.armed).toEqual([]);
  });

  it("refuses a manual skill the user did not mention", () => {
    const plan = planSkills(available, ["sec-audit"], undefined, "just review it");
    expect(plan.unmentioned).toEqual(["sec-audit"]);
    expect(plan.armed).toEqual([]);
    expect(plan.pointers).toEqual([]);
  });

  it("arms a manual skill the user did mention", () => {
    const plan = planSkills(available, ["sec-audit"], undefined, "run sec-audit please");
    expect(plan.armed).toEqual(["sec-audit"]);
    expect(plan.unmentioned).toEqual([]);
  });

  it("arms a non-manual skill without a mention", () => {
    expect(planSkills(available, ["review"], undefined, "").armed).toEqual(["review"]);
  });

  it("keeps missing and unmentioned separate", () => {
    const plan = planSkills(available, ["nope", "sec-audit"], undefined, "");
    expect(plan.missing).toEqual(["nope"]);
    expect(plan.unmentioned).toEqual(["sec-audit"]);
  });
});

describe("pointerLine", () => {
  it("names the file, not the skill", () => {
    expect(pointerLine(skill("review"))).toBe("read /skills/review/SKILL.md before starting");
  });
});

describe("createMentionCache", () => {
  it("answers from the recorded prompt", () => {
    const cache = createMentionCache();
    expect(cache.mentioned("sec-audit")).toBe(false);
    cache.setPrompt("run sec-audit");
    expect(cache.mentioned("sec-audit")).toBe(true);
  });

  it("follows the latest prompt", () => {
    const cache = createMentionCache();
    cache.setPrompt("run sec-audit");
    cache.setPrompt("never mind");
    expect(cache.mentioned("sec-audit")).toBe(false);
  });

  it("holds no message list, which is why it survives compaction", () => {
    const cache = createMentionCache();
    cache.setPrompt("run sec-audit");
    // Compaction rewrites session.state.messages; the cache never read them.
    expect(cache.mentioned("sec-audit")).toBe(true);
  });
});

describe("package-shipped skill (Q51)", () => {
  it("discovers the bundled review-checklist skill through the package skill directory", () => {
    const agentDir = mkdtempSync(join(os.tmpdir(), "pi-agent-brief-test-"));
    try {
      const repoRoot = fileURLToPath(new URL("..", import.meta.url));
      const { skills } = discoverSkills(repoRoot, agentDir);
      expect(skills.map((entry) => entry.name)).toContain("review-checklist");
    } finally {
      rmSync(agentDir, { recursive: true, force: true });
    }
  });

  it("arms the review-checklist skill for the shipped reviewer agent", () => {
    const agentDir = mkdtempSync(join(os.tmpdir(), "pi-agent-brief-test-"));
    try {
      const repoRoot = fileURLToPath(new URL("..", import.meta.url));
      const { skills } = discoverSkills(repoRoot, agentDir);
      const reviewerPath = fileURLToPath(new URL("../agents/reviewer.md", import.meta.url));
      const parsed = parseAgentFile(reviewerPath, readFileSync(reviewerPath, "utf-8"), "package");
      if ("error" in parsed) throw new Error(`reviewer agent failed to load: ${parsed.error}`);
      const plan = planSkills(skills, parsed.agent.skills, undefined, "");
      expect(plan.armed).toContain("review-checklist");
      expect(plan.missing).toEqual([]);
      expect(plan.pointers).toHaveLength(1);
      expect(plan.pointers[0]).toContain("review-checklist");
    } finally {
      rmSync(agentDir, { recursive: true, force: true });
    }
  });
});
