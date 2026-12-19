/**
 * skills.ts — skill resolution, the mention cache, and the arming plan.
 *
 * Pure except for `discoverSkills`, which reads the filesystem once. The plan is a value:
 * given the available skills, the agent's field, the per-call list and the user's message,
 * it says what to arm and what to refuse.
 *
 * Model (`README.md` "Using the `brief` tool", the `skills` bullet):
 *
 *   - `skills: true` is Pi's native loader — hints only, nothing to inject.
 *   - `skills: false` is `noSkills: true` on the child.
 *   - `skills: [name]` arms by name: inject "read <path> before starting".
 *   - A per-call list **unions** with the agent's list (Q12). Replace would degrade silently.
 *   - A manual skill (`disable-model-invocation: true`) is armable only when the user's
 *     message names it (Q14). Nothing is injected for it, so the flag keeps its meaning (Q13).
 *   - Everything is sorted by name, because Pi's `loadSkills` uses an unsorted `readdirSync`
 *     and keeps the first collision it finds (Q38).
 */

import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { loadSkills, type ResourceDiagnostic, type Skill } from "@earendil-works/pi-coding-agent";

/** The package's own skill directory, resolved from this module's location. */
export const PACKAGE_SKILLS_DIR = join(fileURLToPath(new URL("..", import.meta.url)), "skills");

/** The `skills` frontmatter field: inherit, disable, or an explicit allowlist. */
export type SkillField = true | false | string[];

export interface SkillPlan {
  /** Pass `noSkills: true` to the child. */
  disabled: boolean;
  /** Names to arm explicitly, sorted and deduped. */
  armed: string[];
  /** Requested names that do not exist. */
  missing: string[];
  /** Manual skills requested but not mentioned by the user; deliberately not armed. */
  unmentioned: string[];
  /** Pointer lines to inject, one per armed skill. */
  pointers: string[];
}

export interface SkillDiscovery {
  skills: Skill[];
  diagnostics: ResourceDiagnostic[];
}

/** Byte-order comparison, so the plan never depends on discovery order. */
function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * True when `prompt` names `skill`. Case-insensitive, and bounded so that `review` does not
 * match `reviewer` or `pre-review` — a mention is a word, not a substring.
 */
export function mentions(prompt: string, skill: string): boolean {
  if (skill === "") return false;
  const escaped = skill.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^A-Za-z0-9_-])${escaped}([^A-Za-z0-9_-]|$)`, "i").test(prompt);
}

export interface MentionCache {
  /** Record the user's message. Called from `before_agent_start`. */
  setPrompt(prompt: string): void;
  /** True when the recorded message names the skill. */
  mentioned(skill: string): boolean;
}

/**
 * The mention cache lives in the factory closure and holds the prompt text, not the
 * message list. That is why it survives compaction — compaction rewrites
 * `session.state.messages`, which this never reads — and why `/resume` needs the next user
 * message to repopulate it (Q15).
 */
export function createMentionCache(): MentionCache {
  let prompt = "";
  return {
    setPrompt(next: string): void {
      prompt = next;
    },
    mentioned(skill: string): boolean {
      return mentions(prompt, skill);
    },
  };
}

/** The one line injected per armed skill. */
export function pointerLine(skill: Skill): string {
  return `read ${skill.filePath} before starting`;
}

/**
 * Decide what to arm for one call.
 *
 * `available` is the discovered skill list; `agentField` is the agent's frontmatter value;
 * `callField` is the per-call `skills` parameter; `prompt` is the user's message, used only
 * for the manual-skill mention check.
 */
export function planSkills(
  available: readonly Skill[],
  agentField: SkillField,
  callField: readonly string[] | undefined,
  prompt: string,
): SkillPlan {
  const requested = new Set<string>();
  if (Array.isArray(agentField)) for (const name of agentField) requested.add(name);
  if (callField !== undefined) for (const name of callField) requested.add(name);

  // `skills: false` means "no skills at all", unless the call explicitly asks for one.
  const disabled = agentField === false && requested.size === 0;

  const byName = new Map<string, Skill>();
  for (const skill of available) byName.set(skill.name, skill);

  const armed: string[] = [];
  const missing: string[] = [];
  const unmentioned: string[] = [];

  for (const name of [...requested].sort(compareNames)) {
    const skill = byName.get(name);
    if (skill === undefined) {
      missing.push(name);
      continue;
    }
    if (skill.disableModelInvocation && !mentions(prompt, name)) {
      unmentioned.push(name);
      continue;
    }
    armed.push(name);
  }

  const pointers = armed.map((name) => pointerLine(byName.get(name)!));
  return { disabled, armed, missing, unmentioned, pointers };
}

/**
 * Discover skills and sort them. Pi's `loadSkills` does not sort, so two machines can
 * otherwise produce two different prompts for the same tree.
 */
export function discoverSkills(
  cwd: string,
  agentDir: string,
  skillPaths: readonly string[] = [],
): SkillDiscovery {
  // The package's own skills are always available, so agents can arm them by name (Q51).
  const result = loadSkills({ cwd, agentDir, skillPaths: [...skillPaths, PACKAGE_SKILLS_DIR], includeDefaults: true });
  return {
    skills: [...result.skills].sort((a, b) => compareNames(a.name, b.name)),
    diagnostics: result.diagnostics,
  };
}
