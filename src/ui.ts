/**
 * ui.ts — rendering only. It never dispatches work and never decides anything: every
 * function here takes a value that is already final and turns it into text.
 *
 * The text builders are pure and tested; the `Component` wrappers are three lines each,
 * because a TUI component cannot be asserted on without a terminal.
 */

import type { CustomEntry, EntryRenderOptions, Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import type { AgentConfig } from "./agents.ts";
import { UNLIMITED, formatCost, formatTokens } from "./budget.ts";
import type { RunSummary } from "./records.ts";
import type { BriefStatus, BriefStructured } from "./result.ts";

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
  const over =
    details.maxTokens !== null && details.tokens > details.maxTokens
      ? ` over=+${details.tokens - details.maxTokens}`
      : "";
  const header = `[${details.label} ${details.status} ${formatTokens(details.tokens, details.maxTokens ?? UNLIMITED)}${over}${left} cost=${formatCost(details.cost ?? undefined)} ${context} ${session}]`;

  if (!expanded) return header;

  const parts = [header];
  if (details.budgetReason !== undefined && details.budgetReason !== null) {
    parts.push(`[budget] ${details.budgetReason}`);
  }
  if (details.text !== undefined && details.text !== "") parts.push(details.text);
  if (details.truncated) parts.push("[truncated]");
  if (details.stderr !== undefined && details.stderr !== "") parts.push(`stderr:\n${details.stderr}`);
  return parts.join("\n\n");
}

/**
 * One child's display block (Q80). Appended with `pi.appendEntry`, so it renders in the
 * transcript as its own block and never enters the LLM context: the digest is already in
 * the tool result, and duplicating it in context would double the token cost.
 */
export interface StepEntry {
  label: string;
  status: BriefStatus;
  tokens: number;
  /** The effective ceiling, or `null` when the run was unlimited (Q84). */
  maxTokens: number | null;
  cost: number | undefined;
  contextPercent: number | undefined;
  sessionFile: string | undefined;
  sessionRemaining: number | undefined;
  /** A short preview, not the digest: the tool result already carries the full text, and
   *  persisting it twice would double the session file for every child (Q72, Q80). */
  preview: string;
  previewTruncated: boolean;
  budgetReason?: string;
}

/** How much of a child's digest the display block keeps (Q80). */
export const STEP_PREVIEW_CHARS = 1_000;

/** Cut a digest down to the preview the display block keeps. */
export function stepPreview(text: string): { preview: string; previewTruncated: boolean } {
  if (text.length <= STEP_PREVIEW_CHARS) return { preview: text, previewTruncated: false };
  return { preview: text.slice(0, STEP_PREVIEW_CHARS), previewTruncated: true };
}

/** The text of one child's block: the envelope, the budget reason, then the preview when expanded. */
export function renderStepEntryText(entry: StepEntry, expanded: boolean): string {
  const context =
    entry.contextPercent === undefined ? "ctx=?" : `ctx=${Math.round(entry.contextPercent)}%`;
  const session = entry.sessionFile === undefined ? "session=none" : `session=${entry.sessionFile}`;
  const left = entry.sessionRemaining === undefined ? "" : ` left=${entry.sessionRemaining}`;
  const over =
    entry.maxTokens !== null && entry.tokens > entry.maxTokens
      ? ` over=+${entry.tokens - entry.maxTokens}`
      : "";
  const parts = [
    `[${entry.label} ${entry.status} ${formatTokens(entry.tokens, entry.maxTokens ?? UNLIMITED)}${over}${left} cost=${formatCost(entry.cost)} ${context} ${session}]`,
  ];
  if (entry.budgetReason !== undefined) parts.push(`[budget] ${entry.budgetReason}`);
  if (!expanded) return parts.join("\n");
  if (entry.preview !== "") parts.push(entry.preview);
  if (entry.previewTruncated) {
    parts.push(`[preview truncated; the full digest is in the tool result]`);
  }
  return parts.join("\n\n");
}

/** `registerEntryRenderer("brief-step", ...)` for the per-child blocks (Q80). */
export function renderStepEntry(
  entry: CustomEntry<StepEntry>,
  options: EntryRenderOptions,
  _theme: Theme,
): Text {
  return new Text(entry.data === undefined ? "" : renderStepEntryText(entry.data, options.expanded), 1, 0);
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
  const unlimited = session.maxTokens === UNLIMITED;
  const left = unlimited ? "no ceiling" : `${Math.max(0, session.maxTokens - session.tokens)} left`;
  const ceiling =
    session.maxCostUsd === undefined
      ? ""
      : ` of ${formatCost(session.maxCostUsd)}`;
  const lines = [
    `brief usage — session ${session.tokens}${unlimited ? "" : `/${session.maxTokens}`} tokens (${left}), cost ${formatCost(session.cost)}${ceiling}`,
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
