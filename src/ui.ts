/**
 * ui.ts — rendering only. It never dispatches work and never decides anything: every
 * function here takes a value that is already final and turns it into text.
 *
 * The text builders are pure and tested; the `Component` wrappers are three lines each,
 * because a TUI component cannot be asserted on without a terminal.
 */

import type { CustomEntry, EntryRenderOptions, Skill, Theme } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import type { AgentConfig } from "./agents.ts";
import { UNLIMITED, ceilingOrNull, formatCost, formatTokens } from "./budget.ts";
import { formatDuration, type BriefDetails, type BriefOutcome, type BriefStatus } from "./result.ts";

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

/** The JSON type of a value, for the malformed-argument line. */
function jsonType(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

/** The call line: what the model asked for, before anything ran. */
export function renderCallText(args: CallArgs, isWriter?: (agent: string) => boolean): string {
  // A `tasks`/`chain` that is not an array is a malformed call. The single-mode fallback
  // below would render it as `agent worker ""` — a plausible line that hides the failure,
  // which is how a model's JSON-string `tasks` reached the transcript unnoticed (Q115).
  for (const field of ["tasks", "chain"] as const) {
    const value = args[field];
    if (value !== undefined && !Array.isArray(value)) {
      return `agent ${field} <malformed: ${jsonType(value)}>`;
    }
  }
  if (Array.isArray(args.tasks)) {
    if (args.tasks.length === 0) return "agent tasks 0";
    const labels = args.tasks.map((entry, index) => {
      const label = stepLabel(entry, index);
      return willSerialize(entry, isWriter) ? `${label}*` : label;
    });
    const marked = labels.some((label) => label.endsWith("*"));
    return `agent tasks ${args.tasks.length}: ${labels.join(", ")}${marked ? " (* = serialized)" : ""}`;
  }
  if (Array.isArray(args.chain)) {
    const labels = args.chain.map((entry, index) => stepLabel(entry, index));
    return `agent chain ${args.chain.length}: ${labels.join(", ")}`;
  }
  const agentName = typeof args.agent === "string" && args.agent !== "" ? args.agent : "worker";
  const raw = typeof args.task === "string" ? args.task : "";
  const task = raw.replace(/\s+/g, " ").trim();
  const preview = task.length > 80 ? `${task.slice(0, 77)}...` : task;
  return `agent ${agentName} "${preview}"`;
}

/** The result line: the envelope, plus the body and stderr when expanded. */
export function renderResultText(details: BriefDetails, expanded: boolean): string {
  // A result whose label or status is not yet known renders nothing: an empty envelope
  // like `[undefined undefined tokens=undefined ...]` carries no information and only
  // appears while children are still starting. Once a step finishes its entry is
  // appended already filled in, so the filled block shows on its own (Q80).
  if (details.label === undefined || details.status === undefined) return "";
  const context =
    typeof details.contextPercent === "number" && Number.isFinite(details.contextPercent)
      ? `ctx=${Math.round(details.contextPercent)}%`
      : "ctx=?";
  const session =
    details.sessionFile === undefined || details.sessionFile === null
      ? "session=none"
      : `session=${details.sessionFile}`;
  const left =
    details.sessionRemaining === undefined || details.sessionRemaining === null
      ? ""
      : ` left=${details.sessionRemaining}`;
  const over =
    details.maxTokens !== null && details.maxTokens !== undefined && details.tokens > details.maxTokens
      ? ` over=+${details.tokens - details.maxTokens}`
      : "";
  const duration =
    typeof details.durationMs === "number" ? ` dur=${formatDuration(details.durationMs)}` : "";
  const header = `[${details.label} ${details.status}${duration} ${formatTokens(details.tokens, details.maxTokens ?? UNLIMITED)}${over}${left} cost=${formatCost(details.cost ?? undefined)} ${context} ${session}]`;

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
  /** Wall-clock time this child took, in milliseconds (Q107). */
  durationMs?: number;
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

/** Turn a finished step into the display block's data (Q80). */
export function buildStepEntry(outcome: BriefOutcome): StepEntry {
  const { preview, previewTruncated } = stepPreview(outcome.text);
  return {
    label: outcome.label,
    status: outcome.status,
    durationMs: outcome.durationMs,
    tokens: outcome.tokens,
    maxTokens: ceilingOrNull(outcome.maxTokens),
    cost: outcome.cost,
    contextPercent: outcome.contextPercent,
    sessionFile: outcome.sessionFile,
    sessionRemaining: outcome.sessionRemaining,
    preview,
    previewTruncated,
    ...(outcome.budgetReason === undefined ? {} : { budgetReason: outcome.budgetReason }),
  };
}

/** The text of one child's block: the envelope, the budget reason, then the preview when expanded. */
export function renderStepEntryText(entry: StepEntry, expanded: boolean): string {
  // A step whose label or status is not yet known renders nothing: an empty envelope
  // like `[undefined undefined tokens=undefined ...]` carries no information and only
  // appears while children are still starting. Once a step finishes its entry is
  // appended already filled in, so the filled block shows on its own (Q80).
  if (entry.label === undefined || entry.status === undefined) return "";
  const context =
    entry.contextPercent === undefined ? "ctx=?" : `ctx=${Math.round(entry.contextPercent)}%`;
  const session = entry.sessionFile === undefined ? "session=none" : `session=${entry.sessionFile}`;
  const left = entry.sessionRemaining === undefined ? "" : ` left=${entry.sessionRemaining}`;
  const over =
    entry.maxTokens !== null && entry.tokens > entry.maxTokens
      ? ` over=+${entry.tokens - entry.maxTokens}`
      : "";
  const duration = entry.durationMs === undefined ? "" : ` dur=${formatDuration(entry.durationMs)}`;
  const parts = [
    `[${entry.label} ${entry.status}${duration} ${formatTokens(entry.tokens, entry.maxTokens ?? UNLIMITED)}${over}${left} cost=${formatCost(entry.cost)} ${context} ${session}]`,
  ];
  if (entry.budgetReason !== undefined) parts.push(`[budget] ${entry.budgetReason}`);
  if (!expanded) return parts.join("\n");
  if (entry.preview !== "") parts.push(entry.preview);
  if (entry.previewTruncated) {
    parts.push(`[preview truncated; the full digest is in the tool result]`);
  }
  return parts.join("\n\n");
}

/** `registerEntryRenderer("agent-step", ...)` for the per-child blocks (Q80). */
export function renderStepEntry(
  entry: CustomEntry<StepEntry>,
  options: EntryRenderOptions,
  _theme: Theme,
): Text {
  return new Text(entry.data === undefined ? "" : renderStepEntryText(entry.data, options.expanded), 1, 0);
}

/**
 * The message a finished background job pushes into the session (Q108). It is the digest the
 * `agent-result` tool would return, with a header naming the job and how long it took, so the
 * human sees the report and the model gets it without polling. Structural on purpose: `ui.ts`
 * takes the job's fields as an argument instead of importing the job store.
 */
export interface JobReport {
  jobId: string;
  status: string;
  label?: string;
  durationMs?: number;
  error?: string;
  sessionFile?: string;
  /** Confinement level from the pi-confinement extension ("none" | "policy" | "kernel" | "unavailable"). */
  confinementLevel?: string;
  /** The rendered digest blocks; absent for a job restored from the branch (Q72). */
  content?: string;
}

/** The wake-up message for one finished job: a header, then the digest. */
export function jobReportText(job: JobReport): string {
  const name = job.label === undefined ? job.jobId : `${job.jobId} (${job.label})`;
  const took = job.durationMs === undefined ? "" : ` in ${formatDuration(job.durationMs)}`;
  const confinement =
    job.confinementLevel === undefined || job.confinementLevel === "none"
      ? ""
      : ` [confinement: ${job.confinementLevel}]`;
  const head =
    job.status === "failed"
      ? `agent: job ${name} failed${took}${confinement}: ${job.error ?? "unknown error"}`
      : `agent: job ${name} finished${took}${confinement} (${job.status})`;
  const body =
    job.content ??
    (job.sessionFile === undefined
      ? ""
      : `digest not retained; session=${job.sessionFile}`);
  return body === "" ? head : `${head}\n\n${body}`;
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

/** The agent-list fragment appended to the `agent` tool description: first 10 names,
 * then «и ещё N» when there are more than 10. Pure: no host import, no I/O.
 */
export function agentListSuffix(agents: readonly AgentConfig[]): string {
  if (agents.length === 0) return " No agents are registered yet.";
  const shown = agents.slice(0, 10);
  const more = agents.length - shown.length;
  const names = shown.map((agent) => `"${agent.name}"`).join(", ");
  const tail = more > 0 ? `, and ${more} more` : "";
  return ` Available agents: ${names}${tail}. Use /agents for the full list.`;
}

/**
 * One-line skill description for the catalog: whitespace collapsed, trailing period
 * stripped, capped so a long description cannot inflate the per-request prompt.
 */
function shortSkillDescription(description: string): string {
  const text = description.replace(/\s+/g, " ").replace(/\.$/, "").trim();
  return text.length <= 90 ? text : `${text.slice(0, 87)}...`;
}

/**
 * The call shapes the catalog shows the model. The catalog is the only place the model
 * sees the shape of a call, so every entry must be a call `planBrief` accepts: an example
 * that is rejected teaches a failure (Q115). `tests/consistency.test.ts` feeds each entry
 * to `planBrief`.
 */
export const CALL_SHAPES: readonly string[] = [
  'agent({task: "..."})',
  'agent({tasks: [{task: "..."}]})',
  'agent({chain: [{task: "..."}]})',
];

/**
 * The model-facing catalog of agents and skills (Q75). Injected as a system-prompt section
 * so the main-session model knows which subagents it can launch and which skills it can arm
 * for them, without reading a single skill file.
 *
 * Why the skills are listed here even though Pi's `<available_skills>` section already names
 * them: Pi's section tells the model to *read* a skill file when the task matches, which is
 * right for the main session but wrong for delegation. A skill armed for a child is read by
 * the child; reading it in the parent only copies its full text into the main context. The
 * catalog therefore lists name + short description (enough to choose) and states the rule
 * explicitly: arm by name, do not read the file here.
 *
 * It opens with the call shape (Q115): the catalog is the only place the model sees one, and
 * the shape it used to show — `agent({agent: ...})` — is a call `planBrief` rejects.
 *
 * Pure: it formats values it is given.
 */
export function buildCatalog(agents: readonly AgentConfig[], skills: readonly Skill[] = []): string {
  if (agents.length === 0 && skills.length === 0) return "";
  const lines: string[] = [];
  lines.push(`Call shape (exactly one per call): ${CALL_SHAPES.join(" | ")}`);

  if (agents.length > 0) {
    const width = Math.max(...agents.map((agent) => agent.name.length));
    lines.push('Agents (pass a name as agent: "..."):');
    for (const agent of agents) {
      const name = agent.name.padEnd(width);
      const description = agent.description.replace(/\.$/, "");
      const tools = agent.tools === undefined ? "all tools" : agent.tools.join(", ");
      const defaultSkills =
        Array.isArray(agent.skills) && agent.skills.length > 0
          ? `; default skills: ${agent.skills.join(", ")}`
          : "";
      lines.push(`  ${name}  ${description}; tools: ${tools}${defaultSkills}`);
    }
  }

  const visible = skills.filter((skill) => !skill.disableModelInvocation);
  const manual = skills.filter((skill) => skill.disableModelInvocation);
  if (visible.length > 0) {
    const width = Math.max(...visible.map((skill) => skill.name.length));
    lines.push('Skills (pass names as skills: ["..."] to arm it for a child):');
    for (const skill of visible) {
      lines.push(`  ${skill.name.padEnd(width)}  ${shortSkillDescription(skill.description)}`);
    }
  }

  lines.push(
    'Arm a skill by name in the same call: agent({task: "...", skills: ["..."]}); do not read its file in this session — the child reads it. Reading it here only bloats the main context.',
  );
  if (manual.length > 0) {
    lines.push(
      `Manual skills (${manual.map((skill) => skill.name).join(", ")}) are armable only when the user's message names them.`,
    );
  }
  return lines.join("\n");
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


