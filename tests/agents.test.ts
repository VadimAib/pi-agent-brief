/**
 * agents.test.ts — the first unit test. Covers the load contract: what parses, what is
 * rejected, and that the result never depends on filesystem order.
 */

import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { discoverAgents, parseAgentFile } from "../src/agents.ts";
import { evaluatePermission } from "../src/permissions.ts";

const scratch: string[] = [];

function makeTree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "pi-agent-brief-"));
  scratch.push(root);
  for (const [relative, content] of Object.entries(files)) {
    const full = join(root, relative);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content, "utf-8");
  }
  return root;
}

afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("parseAgentFile", () => {
  it("parses a minimal agent", () => {
    const result = parseAgentFile(
      "/x/scout.md",
      "---\ndescription: Fast recon\n---\nYou are a scout.\n",
      "global",
    );
    expect("agent" in result).toBe(true);
    if (!("agent" in result)) return;
    expect(result.agent.name).toBe("scout");
    expect(result.agent.description).toBe("Fast recon");
    expect(result.agent.systemPrompt).toBe("You are a scout.");
    expect(result.agent.promptMode).toBe("replace");
    expect(result.agent.extensions).toBe(true);
    expect(result.agent.skills).toBe(true);
    expect(result.agent.source).toBe("global");
  });

  it("rejects an unknown field instead of ignoring it", () => {
    const result = parseAgentFile(
      "/x/a.md",
      "---\ndescription: d\nmax_turn: 5\n---\nbody\n",
      "global",
    );
    expect(result).toEqual({ error: 'unknown field "max_turn"' });
  });

  it("rejects max_turns with its own message, not the generic unknown-field one (Q45)", () => {
    const result = parseAgentFile(
      "/x/a.md",
      "---\ndescription: d\nmax_turns: 5\n---\nbody\n",
      "global",
    );
    expect(result).toEqual({
      error: '"max_turns" is not supported in v1; the token and cost ceilings replace the turn limit',
    });
  });

  it("rejects inherit_context with its own message, even when false (Q45)", () => {
    const result = parseAgentFile(
      "/x/a.md",
      "---\ndescription: d\ninherit_context: false\n---\nbody\n",
      "global",
    );
    expect(result).toEqual({ error: '"inherit_context" is not supported in v1' });
  });

  it("rejects isolated with its own message instead of silently ignoring it", () => {
    const result = parseAgentFile(
      "/x/a.md",
      "---\ndescription: d\nisolated: true\n---\nbody\n",
      "global",
    );
    expect(result).toEqual({
      error: '"isolated" is not supported in v1; use tools, extensions and skills to scope a child',
    });
  });

  it("rejects a missing description", () => {
    const result = parseAgentFile("/x/a.md", "---\ntools: read\n---\nbody\n", "global");
    expect(result).toEqual({ error: 'missing "description"' });
  });

  it("rejects a name that does not match the file name", () => {
    const result = parseAgentFile(
      "/x/worker.md",
      "---\nname: scout\ndescription: d\n---\nbody\n",
      "global",
    );
    expect(result).toEqual({ error: 'name "scout" does not match file name "worker"' });
  });

  it("accepts a name that matches the file name", () => {
    const result = parseAgentFile(
      "/x/scout.md",
      "---\nname: scout\ndescription: d\n---\nbody\n",
      "global",
    );
    expect("agent" in result).toBe(true);
  });

  it("parses tools as CSV and as an array", () => {
    const csv = parseAgentFile(
      "/x/a.md",
      "---\ndescription: d\ntools: read, grep , find\n---\nbody\n",
      "global",
    );
    const array = parseAgentFile(
      "/x/a.md",
      "---\ndescription: d\ntools: [read, grep]\n---\nbody\n",
      "global",
    );
    expect("agent" in csv && csv.agent.tools).toEqual(["read", "grep", "find"]);
    expect("agent" in array && array.agent.tools).toEqual(["read", "grep"]);
  });

  it("treats tools: none as an empty list", () => {
    const result = parseAgentFile(
      "/x/a.md",
      "---\ndescription: d\ntools: none\n---\nbody\n",
      "global",
    );
    expect("agent" in result && result.agent.tools).toEqual([]);
  });

  it("maps extensions to true or false, and skills to true, false, or an allowlist", () => {
    const inherited = parseAgentFile("/x/a.md", "---\ndescription: d\n---\nbody\n", "global");
    const off = parseAgentFile(
      "/x/a.md",
      "---\ndescription: d\nextensions: false\nskills: false\n---\nbody\n",
      "global",
    );
    const listed = parseAgentFile(
      "/x/a.md",
      "---\ndescription: d\nextensions: true\nskills: sec-audit, review\n---\nbody\n",
      "global",
    );
    expect("agent" in inherited && inherited.agent.extensions).toBe(true);
    expect("agent" in off && off.agent.extensions).toBe(false);
    expect("agent" in listed && listed.agent.extensions).toBe(true);
    expect("agent" in listed && listed.agent.skills).toEqual(["sec-audit", "review"]);
  });

  it("rejects an extensions list, which the host cannot enforce", () => {
    const result = parseAgentFile(
      "/x/a.md",
      "---\ndescription: d\nextensions: mcp__github\n---\nbody\n",
      "global",
    );
    expect(result).toEqual({
      error: '"extensions" must be true or false; a list is not supported in v1',
    });
  });

  it("rejects effect: ask in a permission rule", () => {
    const result = parseAgentFile(
      "/x/a.md",
      '---\ndescription: d\npermissions:\n  - { action: bash, resource: "git push", effect: ask }\n---\nbody\n',
      "global",
    );
    expect(result).toEqual({
      error: 'permissions[0].effect "ask" is not supported in subagents; use "allow" or "deny"',
    });
  });

  it("parses permission rules in order", () => {
    const result = parseAgentFile(
      "/x/a.md",
      '---\ndescription: d\npermissions:\n  - { action: "*", resource: "*", effect: deny }\n  - { action: read, resource: "src/**", effect: allow }\n---\nbody\n',
      "global",
    );
    expect("agent" in result && result.agent.permissions).toEqual([
      { action: "*", resource: "*", effect: "deny" },
      { action: "read", resource: "src/**", effect: "allow" },
    ]);
  });

  it("rejects an invalid thinking level", () => {
    const result = parseAgentFile(
      "/x/a.md",
      "---\ndescription: d\nthinking: extreme\n---\nbody\n",
      "global",
    );
    expect(result).toEqual({ error: '"thinking" must be one of off, minimal, low, medium, high, xhigh, max' });
  });

  it("rejects an out-of-range temperature", () => {
    const result = parseAgentFile(
      "/x/a.md",
      "---\ndescription: d\ntemperature: 3\n---\nbody\n",
      "global",
    );
    expect(result).toEqual({ error: '"temperature" must be a number between 0 and 2' });
  });

  it("parses the budget and determinism fields", () => {
    const result = parseAgentFile(
      "/x/a.md",
      "---\ndescription: d\nmax_tokens: 50000\nmax_cost_usd: 0.25\ntemperature: 0\nseed: 7\n---\nbody\n",
      "global",
    );
    expect("agent" in result).toBe(true);
    if (!("agent" in result)) return;
    expect(result.agent.maxTokens).toBe(50000);
    expect(result.agent.maxCostUsd).toBe(0.25);
    expect(result.agent.temperature).toBe(0);
    expect(result.agent.seed).toBe(7);
  });

  it("parses the confinement field", () => {
    const result = parseAgentFile(
      "/x/a.md",
      "---\ndescription: d\nconfinement: kernel\n---\nbody\n",
      "global",
    );
    expect("agent" in result).toBe(true);
    if (!("agent" in result)) return;
    expect(result.agent.confinement).toBe("kernel");
  });

  it("rejects an invalid confinement value", () => {
    const result = parseAgentFile(
      "/x/a.md",
      "---\ndescription: d\nconfinement: bad\n---\nbody\n",
      "global",
    );
    expect("error" in result).toBe(true);
    if ("error" in result) {
      expect(result.error).toContain("confinement");
      expect(result.error).toContain("none, policy, kernel");
    }
  });
});

describe("discoverAgents", () => {
  it("sorts by name regardless of the order files were written", () => {
    const root = makeTree({
      "global/agents/zulu.md": "---\ndescription: z\n---\nz\n",
      "global/agents/alpha.md": "---\ndescription: a\n---\na\n",
      "global/agents/mike.md": "---\ndescription: m\n---\nm\n",
    });
    const { agents } = discoverAgents(join(root, "project"), join(root, "global"));
    // The three shipped package agents are the baseline every discovery result carries (Q47).
    expect(agents.map((agent) => agent.name)).toEqual(["alpha", "mike", "reviewer", "scout", "worker", "zulu"]);
  });

  it("lets a project agent override a global one with the same name", () => {
    const root = makeTree({
      "global/agents/scout.md": "---\ndescription: global scout\n---\ng\n",
      "project/.pi/agents/scout.md": "---\ndescription: project scout\n---\np\n",
    });
    const { agents } = discoverAgents(join(root, "project"), join(root, "global"));
    // The project scout shadows both the global scout and the shipped package scout; the
    // two package agents without a rival remain.
    expect(agents).toHaveLength(3);
    const scout = agents.find((agent) => agent.name === "scout");
    expect(scout?.description).toBe("project scout");
    expect(scout?.source).toBe("project");
  });

  it("reports a bad file as a diagnostic and keeps the good ones", () => {
    const root = makeTree({
      "global/agents/good.md": "---\ndescription: ok\n---\nbody\n",
      "global/agents/bad.md": "---\ndescription: d\nbogus: 1\n---\nbody\n",
    });
    const { agents, diagnostics } = discoverAgents(join(root, "project"), join(root, "global"));
    expect(agents.map((agent) => agent.name)).toEqual(["good", "reviewer", "scout", "worker"]);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.message).toBe('unknown field "bogus"');
  });

  it("returns the package baseline when neither directory exists", () => {
    const root = makeTree({});
    const { agents, diagnostics } = discoverAgents(join(root, "project"), join(root, "global"));
    expect(agents.map((agent) => agent.name)).toEqual(["reviewer", "scout", "worker"]);
    expect(diagnostics).toEqual([]);
  });

  it("discovers the shipped package agents (Q47)", () => {
    // Regression: the package directory must resolve to the real package root, not the
    // drive root — `new URL("../..", ...)` from a file lands one level too high.
    const repoRoot = fileURLToPath(new URL("..", import.meta.url));
    const { agents } = discoverAgents(repoRoot, tmpdir());
    const names = agents.map((agent) => agent.name);
    expect(names).toEqual(expect.arrayContaining(["reviewer", "scout", "worker"]));
    for (const name of ["reviewer", "scout", "worker"]) {
      const agent = agents.find((entry) => entry.name === name);
      expect(agent?.source).toBe("package");
    }
  });

  it("lets a project agent shadow a same-named package agent", () => {
    const root = makeTree({ "project/.pi/agents/worker.md": "---\ndescription: project worker\n---\nbody\n" });
    const { agents } = discoverAgents(join(root, "project"), tmpdir());
    const worker = agents.find((agent) => agent.name === "worker");
    expect(worker?.source).toBe("project");
    expect(worker?.description).toBe("project worker");
  });
});

describe("shipped agents (Q112)", () => {
  const repoRoot = fileURLToPath(new URL("..", import.meta.url));

  function shipped(name: string) {
    const path = join(repoRoot, "agents", `${name}.md`);
    const parsed = parseAgentFile(path, readFileSync(path, "utf-8"), "package");
    if ("error" in parsed) throw new Error(`${name} failed to load: ${parsed.error}`);
    return parsed.agent;
  }

  it("closes nested delegation on worker, the one shipped agent that inherits extensions", () => {
    const worker = shipped("worker");
    // `extensions: true` is what gives the child the `agent` tool in the first place.
    expect(worker.extensions).toBe(true);
    expect(worker.disallowedTools).toEqual(["agent", "agent-result"]);
  });

  it("denies secret reads in the two read-only agents and still allows the template", () => {
    for (const name of ["scout", "reviewer"]) {
      const agent = shipped(name);
      expect(agent.tools).toEqual(["read", "glob", "grep", "ls"]);
      const rules = agent.permissions ?? [];
      const read = (resource: string) =>
        evaluatePermission(rules, { kind: "path", action: "read", resource, cwd: repoRoot }).effect;
      // A pattern with no `/` matches the base name at any depth, so one rule covers a tree.
      expect(read(".env")).toBe("deny");
      expect(read("src/.env")).toBe("deny");
      expect(read(".env.local")).toBe("deny");
      expect(read("certs/server.pem")).toBe("deny");
      expect(read("id_rsa")).toBe("deny");
      // Last matching rule wins, so the harmless template stays readable.
      expect(read(".env.example")).toBe("allow");
      expect(read("src/index.ts")).toBe("allow");
    }
  });
});
