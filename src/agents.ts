/**
 * agents.ts — Agent discovery, frontmatter parsing, validation.
 *
 * Pure: the only I/O is reading the agent directories. No process, no clock, no
 * network. Every list is sorted by name so the prompt never depends on the order the
 * filesystem happens to return.
 *
 * Format is the lineage-compatible subset documented in `README.md` ("Writing an agent"). An
 * unknown field is a load error, never silently ignored: a field the author wrote and
 * we dropped is a behaviour change nobody can see.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { basename, join } from "node:path";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { parsePermissionRules, type PermissionRule } from "./permissions.ts";

/** Directory of agents bundled with this package, resolved from this module's location. */
const PACKAGE_AGENTS_DIR = join(fileURLToPath(new URL("..", import.meta.url)), "agents");

// The rule model lives in permissions.ts, which owns evaluation and realpath. Re-exported
// here so a caller that only knows about agents does not have to reach across layers.
export type { PermissionEffect, PermissionRule } from "./permissions.ts";

export type PromptMode = "replace" | "append";

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type ConfinementLevel = "none" | "policy" | "kernel";

export type InheritField = true | string[] | false;

export interface AgentConfig {
  name: string;
  description: string;
  tools?: string[];
  model?: string;
  thinking?: ThinkingLevel;
  promptMode: PromptMode;
  /** `true` inherits every discovered extension, `false` inherits none. A list is not
   *  supported in v1: the host has no extension allowlist flag, so a list would be a
   *  silent no-op. */
  extensions: boolean;
  skills: InheritField;
  disallowedTools?: string[];
  permissions?: PermissionRule[];
  maxTokens?: number;
  maxCostUsd?: number;
  temperature?: number;
  seed?: number;
  systemPrompt: string;
  /** Default confinement level for children of this agent (Q-confinement). Absent means
   *  "inherit from the call / pi-confinement extension". `kernel` requires the
   *  `--agent-allow-kernel` flag or a UI confirmation. */
  confinement?: ConfinementLevel;
  source: "project" | "global" | "package";
  filePath: string;
}

export interface AgentDiagnostic {
  filePath: string;
  message: string;
}

export interface DiscoveryResult {
  agents: AgentConfig[];
  diagnostics: AgentDiagnostic[];
}

/** Every field the loader accepts. Anything else is a load error. */
const KNOWN_FIELDS: ReadonlySet<string> = new Set([
  "name",
  "description",
  "tools",
  "model",
  "thinking",
  "prompt_mode",
  "extensions",
  "skills",
  "disallowed_tools",
  "permissions",
  "max_tokens",
  "max_cost_usd",
  "temperature",
  "seed",
  "confinement",
]);

/**
 * Lineage-known fields that are out of the v1 load contract (Q45): `maxTurns` duplicates
 * the token and cost ceilings, and `inheritContext` is out of v1 scope. A presence is a
 * load error with its own message, never a silent skip.
 */
const REJECTED_FIELDS: Record<string, string> = {
  max_turns: '"max_turns" is not supported in v1; the token and cost ceilings replace the turn limit',
  inherit_context: '"inherit_context" is not supported in v1',
  isolated: '"isolated" is not supported in v1; use tools, extensions and skills to scope a child',
};

const THINKING_LEVELS: readonly ThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

/** Byte-order comparison. Locale-independent, so the same tree sorts the same everywhere. */
function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

/** Parse a comma-separated list or a YAML array. `"none"` and empty mean an empty list. */
function list(value: unknown): string[] | undefined {
  const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : undefined;
  if (raw === undefined) return undefined;
  const items = raw
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item !== "" && item !== "none");
  return items;
}

function int(value: unknown, min: number): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= min ? value : undefined;
}

function num(value: unknown, min: number, max: number): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max
    ? value
    : undefined;
}

/** `skills`: `true` inherits everything, `false` inherits nothing, a list is an allowlist. */
function inherit(value: unknown): InheritField {
  if (value === undefined || value === null || value === true) return true;
  if (value === false) return false;
  const items = list(value);
  return items && items.length > 0 ? items : false;
}

/**
 * `extensions` is boolean only in v1. The host exposes `--no-extensions` and
 * `--extension <path>`, but no allowlist flag, so a list cannot be enforced; accepting it
 * would be the silent skip the load contract forbids.
 */
function extensionsField(value: unknown): boolean | { error: string } {
  if (value === undefined || value === null || value === true) return true;
  if (value === false) return false;
  return { error: '"extensions" must be true or false; a list is not supported in v1' };
}

/**
 * Parse one agent file. Returns the config or a one-line reason it was rejected.
 *
 * The name comes from the file name, not from frontmatter. A `name` field is accepted
 * only when it matches, so copying an agent to a different file name fails loudly
 * instead of producing two names for one thing.
 */
export function parseAgentFile(
  filePath: string,
  content: string,
  source: "project" | "global" | "package",
): { agent: AgentConfig } | { error: string } {
  const name = basename(filePath, ".md");

  let frontmatter: Record<string, unknown>;
  let body: string;
  try {
    const parsed = parseFrontmatter<Record<string, unknown>>(content);
    frontmatter = parsed.frontmatter;
    body = parsed.body;
  } catch (error) {
    return { error: `frontmatter is not valid YAML: ${error instanceof Error ? error.message : String(error)}` };
  }

  for (const key of Object.keys(frontmatter)) {
    if (key in REJECTED_FIELDS) return { error: REJECTED_FIELDS[key]! };
    if (!KNOWN_FIELDS.has(key)) return { error: `unknown field "${key}"` };
  }

  const declaredName = str(frontmatter.name);
  if (declaredName !== undefined && declaredName !== name) {
    return { error: `name "${declaredName}" does not match file name "${name}"` };
  }

  const description = str(frontmatter.description);
  if (description === undefined) return { error: `missing "description"` };

  const thinkingRaw = str(frontmatter.thinking);
  if (thinkingRaw !== undefined && !THINKING_LEVELS.includes(thinkingRaw as ThinkingLevel)) {
    return { error: `"thinking" must be one of ${THINKING_LEVELS.join(", ")}` };
  }

  const promptModeRaw = str(frontmatter.prompt_mode);
  if (promptModeRaw !== undefined && promptModeRaw !== "replace" && promptModeRaw !== "append") {
    return { error: `"prompt_mode" must be "replace" or "append"` };
  }

  let permissions: PermissionRule[] | undefined;
  if (frontmatter.permissions !== undefined) {
    const parsed = parsePermissionRules(frontmatter.permissions);
    if (typeof parsed === "string") return { error: parsed };
    permissions = parsed;
  }

  const maxTokensRaw = frontmatter.max_tokens;
  if (maxTokensRaw !== undefined && int(maxTokensRaw, 1) === undefined) {
    return { error: `"max_tokens" must be a positive integer` };
  }

  const maxCostRaw = frontmatter.max_cost_usd;
  if (maxCostRaw !== undefined && num(maxCostRaw, 0, Number.MAX_SAFE_INTEGER) === undefined) {
    return { error: `"max_cost_usd" must be a non-negative number` };
  }

  const temperatureRaw = frontmatter.temperature;
  if (temperatureRaw !== undefined && num(temperatureRaw, 0, 2) === undefined) {
    return { error: `"temperature" must be a number between 0 and 2` };
  }

  const seedRaw = frontmatter.seed;
  if (seedRaw !== undefined && int(seedRaw, 0) === undefined) {
    return { error: `"seed" must be a non-negative integer` };
  }

  const CONFINEMENT_LEVELS: readonly ConfinementLevel[] = ["none", "policy", "kernel"];
  const confinementRaw = str(frontmatter.confinement);
  if (confinementRaw !== undefined && !CONFINEMENT_LEVELS.includes(confinementRaw as ConfinementLevel)) {
    return { error: `"confinement" must be one of ${CONFINEMENT_LEVELS.join(", ")}` };
  }

  const extensions = extensionsField(frontmatter.extensions);
  if (typeof extensions === "object") return { error: extensions.error };

  const agent: AgentConfig = {
    name,
    description,
    promptMode: promptModeRaw === "append" ? "append" : "replace",
    extensions,
    skills: inherit(frontmatter.skills),
    systemPrompt: body.trim(),
    source,
    filePath,
  };

  const tools = list(frontmatter.tools);
  if (tools !== undefined) agent.tools = tools;

  const model = str(frontmatter.model);
  if (model !== undefined) agent.model = model;

  if (thinkingRaw !== undefined) agent.thinking = thinkingRaw as ThinkingLevel;

  const disallowedTools = list(frontmatter.disallowed_tools);
  if (disallowedTools !== undefined) agent.disallowedTools = disallowedTools;

  if (permissions !== undefined) agent.permissions = permissions;

  const maxTokens = int(frontmatter.max_tokens, 1);
  if (maxTokens !== undefined) agent.maxTokens = maxTokens;

  const maxCostUsd = num(frontmatter.max_cost_usd, 0, Number.MAX_SAFE_INTEGER);
  if (maxCostUsd !== undefined) agent.maxCostUsd = maxCostUsd;

  const temperature = num(frontmatter.temperature, 0, 2);
  if (temperature !== undefined) agent.temperature = temperature;

  const seed = int(frontmatter.seed, 0);
  if (seed !== undefined) agent.seed = seed;

  if (confinementRaw !== undefined) agent.confinement = confinementRaw as ConfinementLevel;

  return { agent };
}

/** The agents shipped with this package (lowest discovery precedence), for the tool description. */
export function loadShippedAgents(): AgentConfig[] {
  const diagnostics: AgentDiagnostic[] = [];
  return loadFromDir(PACKAGE_AGENTS_DIR, "package", diagnostics);
}

/** Read every `.md` in one directory, sorted by file name. Missing directory is not an error. */
function loadFromDir(
  dir: string,
  source: "project" | "global" | "package",
  diagnostics: AgentDiagnostic[],
): AgentConfig[] {
  if (!existsSync(dir)) return [];

  let entries: string[];
  try {
    entries = readdirSync(dir)
      .filter((entry) => entry.endsWith(".md"))
      .sort(compareNames);
  } catch (error) {
    diagnostics.push({
      filePath: dir,
      message: `cannot read directory: ${error instanceof Error ? error.message : String(error)}`,
    });
    return [];
  }

  const agents: AgentConfig[] = [];
  for (const entry of entries) {
    const filePath = join(dir, entry);
    let content: string;
    try {
      content = readFileSync(filePath, "utf-8");
    } catch (error) {
      diagnostics.push({
        filePath,
        message: `cannot read file: ${error instanceof Error ? error.message : String(error)}`,
      });
      continue;
    }
    const result = parseAgentFile(filePath, content, source);
    if ("error" in result) {
      diagnostics.push({ filePath, message: result.error });
      continue;
    }
    agents.push(result.agent);
  }
  return agents;
}

/**
 * Discover agents from the global directory and the project directory.
 *
 * Project agents override global ones with the same name. The result is sorted by name
 * so the tool description and the `/agents` listing are identical on every machine.
 */
export function discoverAgents(cwd: string, agentDir: string): DiscoveryResult {
  const diagnostics: AgentDiagnostic[] = [];

  // Package agents are the baseline (lowest precedence); project agents shadow
  // same-named package agents, and global agents shadow package agents too.
  const packageAgents = loadFromDir(PACKAGE_AGENTS_DIR, "package", diagnostics);
  const globalAgents = loadFromDir(join(agentDir, "agents"), "global", diagnostics);
  const projectAgents = loadFromDir(join(cwd, ".pi", "agents"), "project", diagnostics);

  const byName = new Map<string, AgentConfig>();
  for (const agent of packageAgents) byName.set(agent.name, agent);
  for (const agent of globalAgents) byName.set(agent.name, agent);
  for (const agent of projectAgents) byName.set(agent.name, agent);

  const agents = [...byName.values()].sort((a, b) => compareNames(a.name, b.name));
  return { agents, diagnostics };
}
