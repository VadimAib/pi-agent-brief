/**
 * ui.ts — rendering only. It never dispatches work and never decides anything: every
 * function here takes a value that is already final and turns it into text.
 *
 * The text builders are pure and tested; the `Component` wrappers are three lines each,
 * because a TUI component cannot be asserted on without a terminal.
 */

import type { Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import type { AgentConfig } from "./agents.ts";
import { formatCost } from "./budget.ts";
import type { RunSummary } from "./records.ts";
import type { BriefStructured } from "./result.ts";

/** What the tool result carries in `details`, so the renderer needs no second lookup. */
export interface BriefDetails extends BriefStructured {
  text?: string;
  stderr?: string;
}

/**
 * The arguments a renderer may see. Deliberately loose: the renderer runs before
 * validation, so it must survive whatever the model actually sent.
 */
export interface CallArgs {
  agent?: unknown;
  task?: unknown;
  tasks?: unknown;
  chain?: unknown;
}

/** The label a step will get, mirroring `parseStep`'s default. */
function stepLabel(entry: unknown, index: number): string {
  if (typeof entry === "object" && entry !== null) {
    const record = entry as Record<string, unknown>;
    const label = typeof record.label === "string" ? record.label.trim() : "";
    if (label !== "") return label;
    const agent = typeof record.agent === "string" ? record.agent.trim() : "";
    if (agent !== "") return `${agent}-${index + 1}`;
  }
  return `worker-${index + 1}`;
}

/**
 * True when the step will wait for other writers. Mirrors `isWriterStep` without importing
 * `tool.ts` (the layer rule forbids it): an explicit `writes` wins, otherwise the caller's
 * resolver decides, and an unknown agent is treated as a writer.
 */
function willSerialize(entry: unknown, isWriter: ((agent: string) => boolean) | undefined): boolean {
  const record = typeof entry === "object" && entry !== null ? (entry as Record<string, unknown>) : {};
  if (record.writes === false) return false;
  if (record.writes === true) return true;
  const agent = typeof record.agent === "string" && record.agent.trim() !== "" ? record.agent.trim() : "worker";
  return isWriter === undefined ? true : isWriter(agent);
}

/** The call line: what the model asked for, before anything ran. */
export function renderCallText(args: CallArgs, isWriter?: (agent: string) => boolean): string {
  if (Array.isArray(args.tasks)) {
    if (args.tasks.length === 0) return "brief tasks 0";
    const labels = args.tasks.map((entry, index) => {
      const label = stepLabel(entry, index);
      return willSerialize(entry, isWriter) ? `${label}*` : label;
    });
    const marked = labels.some((label) => label.endsWith("*"));
    return `brief tasks ${args.tasks.length}: ${labels.join(", ")}${marked ? " (* = serialized)" : ""}`;
  }
  if (Array.isArray(args.chain)) {
    const labels = args.chain.map((entry, index) => stepLabel(entry, index));
    return `brief chain ${args.chain.length}: ${labels.join(", ")}`;
  }
  const agent = typeof args.agent === "string" && args.agent !== "" ? args.agent : "worker";
  const raw = typeof args.task === "string" ? args.task : "";
  const task = raw.replace(/\s+/g, " ").trim();
  const preview = task.length > 80 ? `${task.slice(0, 77)}...` : task;
  return `brief ${agent} "${preview}"`;
}

/** The result line: the envelope, plus the body and stderr when expanded. */
export function renderResultText(details: BriefDetails, expanded: boolean): string {
  const context =
    details.contextPercent === null ? "ctx=?" : `ctx=${Math.round(details.contextPercent)}%`;
  const session = details.sessionFile === null ? "session=none" : `session=${details.sessionFile}`;
  const left = details.sessionRemaining === null ? "" : ` left=${details.sessionRemaining}`;
  const header = `[${details.label} ${details.status} tokens=${details.tokens}/${details.maxTokens}${left} cost=${formatCost(details.cost ?? undefined)} ${context} ${session}]`;

  if (!expanded) return header;

  const parts = [header];
  if (details.text !== undefined && details.text !== "") parts.push(details.text);
  if (details.truncated) parts.push("[truncated]");
  if (details.stderr !== undefined && details.stderr !== "") parts.push(`stderr:\n${details.stderr}`);
  return parts.join("\n\n");
}

/**
 * The `/agents` listing. Sorted by the caller; the source marker is the only thing that
 * distinguishes two agents with the same name, and a project agent shadows a global one.
 */
export function agentsListing(agents: readonly AgentConfig[]): string {
  if (agents.length === 0) return "No agents found. Add one to .pi/agents/<name>.md.";
  const width = Math.max(...agents.map((agent) => agent.name.length));
  return agents
    .map((agent) => {
      const name = agent.name.padEnd(width);
      const marker = agent.source === "project" ? "*" : " ";
      return `${marker} ${name}  ${agent.description}`;
    })
    .join("\n");
}

/**
 * The model-facing catalog of agents (Q75). Injected as a system-prompt section so the
 * main-session model knows which subagents it can launch. Skills are already listed
 * natively by Pi's `<skills>` section, so this only names the agents and connects the
 * skill list to the `brief` tool. Pure: it formats a value it is given.
 */
export function buildCatalog(agents: readonly AgentConfig[]): string {
  if (agents.length === 0) return "";
  const width = Math.max(...agents.map((agent) => agent.name.length));
  const lines = agents.map((agent) => {
    const name = agent.name.padEnd(width);
    const description = agent.description.replace(/\.$/, "");
    const tools = agent.tools === undefined ? "all tools" : agent.tools.join(", ");
    const skills =
      Array.isArray(agent.skills) && agent.skills.length > 0
        ? `; default skills: ${agent.skills.join(", ")}`
        : "";
    return `  ${name}  ${description}; tools: ${tools}${skills}`;
  });
  return [
    "Agents (pass to brief({agent: ...})):",
    ...lines,
    "Skills listed in <skills> can be armed for a child via brief({skills: [...]}).",
  ].join("\n");
}

export interface RetainedRun {
  label: string;
  text: string;
  at: number;
}

export interface ConversationStore {
  add(run: RetainedRun): void;
  get(label: string): RetainedRun | undefined;
  list(): RetainedRun[];
  clear(): void;
}

/**
 * In-memory retention of the last few child conversations (Q19). There is no `resume` in
 * v1, so this is the only way to check a digest that looks wrong. Bounded, because an
 * unbounded store in a long session is a leak.
 */
export function createConversationStore(limit = 20): ConversationStore {
  const runs: RetainedRun[] = [];
  return {
    add(run: RetainedRun): void {
      runs.push(run);
      while (runs.length > limit) runs.shift();
    },
    get(label: string): RetainedRun | undefined {
      for (let index = runs.length - 1; index >= 0; index -= 1) {
        if (runs[index]!.label === label) return runs[index];
      }
      return undefined;
    },
    list(): RetainedRun[] {
      return [...runs];
    },
    clear(): void {
      runs.length = 0;
    },
  };
}

/** `renderCall` for the tool definition. */
export function renderCall(
  args: CallArgs,
  _theme: Theme,
  isWriter?: (agent: string) => boolean,
): Text {
  return new Text(renderCallText(args, isWriter), 1, 0);
}

/** `renderResult` for the tool definition. */
export function renderResult(details: BriefDetails, expanded: boolean, _theme: Theme): Text {
  return new Text(renderResultText(details, expanded), 1, 0);
}

/** The session side of the usage report: what the budget accumulator knows. */
export interface UsageSession {
  tokens: number;
  maxTokens: number;
  cost: number | undefined;
  maxCostUsd?: number;
}

/**
 * The `/brief-usage` report (Q71). Two questions, one screen: how much is left, and where
 * the spend went. Deliberately no averages — over two or three runs they mislead.
 */
export function usageReport(summary: RunSummary, session: UsageSession): string {
  const left = Math.max(0, session.maxTokens - session.tokens);
  const ceiling =
    session.maxCostUsd === undefined
      ? ""
      : ` of ${formatCost(session.maxCostUsd)}`;
  const lines = [
    `brief usage — session ${session.tokens}/${session.maxTokens} tokens (${left} left), cost ${formatCost(session.cost)}${ceiling}`,
  ];

  if (summary.runs === 0) {
    lines.push("  no runs recorded in this session");
    return lines.join("\n");
  }

  const width = Math.max(5, ...summary.byLabel.map((entry) => entry.label.length));
  lines.push(`  ${"label".padEnd(width)}  runs   tokens      cost  last`);
  for (const entry of summary.byLabel) {
    const when = entry.lastAt === 0 ? "-" : new Date(entry.lastAt).toISOString().slice(0, 16).replace("T", " ");
    lines.push(
      `  ${entry.label.padEnd(width)}  ${String(entry.runs).padStart(4)}  ${String(entry.tokens).padStart(7)}  ${formatCost(entry.cost).padStart(9)}  ${entry.lastStatus} ${when}`,
    );
  }
  lines.push(
    `  ${"total".padEnd(width)}  ${String(summary.runs).padStart(4)}  ${String(summary.tokens).padStart(7)}  ${formatCost(summary.cost).padStart(9)}`,
  );
  return lines.join("\n");
}
