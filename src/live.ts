/**
 * live.ts — the live view of a running child: a registry, pure text builders, and one
 * overlay component (Q82).
 *
 * It never spawns a process and never dispatches work. It reads and steers a `ChildClient`
 * that `runner.ts` already created: `getMessages`/`getSessionStats` to show the transcript,
 * `steer`/`followUp`/`abort` to intervene. The overlay is opened from a command handler,
 * never from `execute`, because awaiting `ctx.ui.custom` inside a tool call would stall the
 * run.
 *
 * The text builders are pure and tested; the component is thin, because a TUI component
 * cannot be asserted on without a terminal.
 */

import type { ExtensionContext, ExtensionUIContext, Theme } from "@earendil-works/pi-coding-agent";
import {
  matchesKey,
  truncateToWidth,
  type Component,
  type Focusable,
  type TUI,
} from "@earendil-works/pi-tui";
import type { ChildClient, ChildStats } from "./runner.ts";

/** One child the parent can still reach: the client is live until `runChild` returns. */
export interface LiveChild {
  label: string;
  agent: string;
  client: ChildClient;
  startedAt: number;
  status: "running" | "done";
  tokens?: number;
  contextPercent?: number;
  sessionFile?: string;
}

export interface LiveRegistry {
  add(child: LiveChild): void;
  /** Mark a child done; the entry stays so a late overlay can still show its last state. */
  end(label: string, patch?: Partial<LiveChild>): void;
  get(label: string): LiveChild | undefined;
  list(): LiveChild[];
  clear(): void;
}

/**
 * Bounded on purpose: a long session can start hundreds of children, and the registry is
 * only a view. The oldest entry is evicted first.
 */
export function createLiveRegistry(limit = 50): LiveRegistry {
  const children = new Map<string, LiveChild>();
  return {
    add(child: LiveChild): void {
      children.set(child.label, child);
      while (children.size > limit) {
        const oldest = children.keys().next().value;
        if (oldest === undefined) break;
        children.delete(oldest);
      }
    },
    end(label: string, patch?: Partial<LiveChild>): void {
      const child = children.get(label);
      if (child === undefined) return;
      // Mutate in place: an overlay opened before the child finished holds this reference,
      // so replacing the object would leave its header saying "running" forever.
      Object.assign(child, { status: "done", ...patch });
    },
    get(label: string): LiveChild | undefined {
      return children.get(label);
    },
    list(): LiveChild[] {
      return [...children.values()];
    },
    clear(): void {
      children.clear();
    },
  };
}

/** One line of the `/brief-live` listing, paired with the child it describes. */
export interface LiveListEntry {
  child: LiveChild;
  line: string;
}

/**
 * The `/brief-live` listing: running first, then by start time. The caller uses the same
 * entries for the selector and for the mapping back to a child, so the order cannot drift.
 */
export function liveListEntries(children: readonly LiveChild[], now: number): LiveListEntry[] {
  const ordered = [...children].sort((a, b) => {
    if (a.status !== b.status) return a.status === "running" ? -1 : 1;
    return a.startedAt - b.startedAt;
  });
  return ordered.map((child) => {
    const seconds = Math.max(0, Math.floor((now - child.startedAt) / 1000));
    const tokens = child.tokens === undefined ? "" : `, ${child.tokens} tokens`;
    return { child, line: `${child.label} (${child.agent}) — ${seconds}s${tokens} ${child.status}` };
  });
}

/** The `/brief-live` listing as text, or the empty-state sentence. */
export function liveListText(children: readonly LiveChild[], now: number): string {
  if (children.length === 0) {
    return "No brief children are running. Start one with brief({...}).";
  }
  return liveListEntries(children, now)
    .map((entry) => entry.line)
    .join("\n");
}

/** One message as a role and a text body, or `undefined` when the shape is unknown. */
function messageText(message: unknown): { role: string; text: string } | undefined {
  if (typeof message !== "object" || message === null) return undefined;
  const record = message as { role?: unknown; content?: unknown };
  // A shape with neither a role nor content is not a message; skip it rather than print "?".
  if (record.role === undefined && record.content === undefined) return undefined;
  const role = typeof record.role === "string" ? record.role : "?";
  const content = record.content;

  let text = "";
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const part of content) {
      if (typeof part === "string") {
        parts.push(part);
        continue;
      }
      if (typeof part !== "object" || part === null) continue;
      const fields = part as { type?: unknown; text?: unknown; name?: unknown };
      if (fields.type === "text" && typeof fields.text === "string") parts.push(fields.text);
      else if (fields.type === "toolCall" && typeof fields.name === "string") {
        parts.push(`[tool: ${fields.name}]`);
      }
    }
    text = parts.join("\n");
  }
  return { role, text };
}

/**
 * The transcript as lines: `role: text`, continuation lines indented. Each message is cut
 * to `maxChars` and the result keeps the last `maxLines`, so a long run cannot flood the
 * overlay.
 */
export function transcriptLines(
  messages: readonly unknown[],
  maxLines = 200,
  maxChars = 400,
): string[] {
  const lines: string[] = [];
  for (const message of messages) {
    const parsed = messageText(message);
    if (parsed === undefined) continue;
    const text =
      parsed.text.length > maxChars ? `${parsed.text.slice(0, maxChars)}…` : parsed.text;
    const body = text.split("\n");
    lines.push(`${parsed.role}: ${body[0] ?? ""}`);
    for (const line of body.slice(1)) lines.push(`  ${line}`);
  }
  return lines.slice(-maxLines);
}

/** What the overlay returns when it closes. The command handler performs the action. */
export type LiveViewAction = "close" | "send" | "abort";

const LOADING = "loading the child transcript…";

/**
 * The read-only transcript overlay. `s` and `a` close it and return an action, so the
 * command handler can open the dialog it needs without nesting one overlay in another.
 */
export class LiveViewComponent implements Component, Focusable {
  /** Set by the TUI when focus changes. */
  focused = false;

  private lines: string[] = [LOADING];
  private header: string;
  private unsubscribe: (() => void) | undefined;
  private closed = false;

  constructor(
    private readonly tui: TUI,
    private readonly theme: Theme,
    private readonly child: LiveChild,
    private readonly done: (action: LiveViewAction) => void,
  ) {
    this.header = this.headerText();
    void this.refresh();
    this.unsubscribe = child.client.onEvent((event) => {
      const type = typeof event === "object" && event !== null ? (event as { type?: unknown }).type : undefined;
      // Only the events that change the transcript: `message_update` fires per token and
      // would turn the overlay into a polling loop.
      if (type === "message_end" || type === "tool_execution_end" || type === "turn_end") {
        void this.refresh();
      }
    });
  }

  private headerText(): string {
    const seconds = Math.max(0, Math.floor((Date.now() - this.child.startedAt) / 1000));
    const tokens = this.child.tokens === undefined ? "" : `, ${this.child.tokens} tokens`;
    return `[${this.child.label} ${this.child.agent} ${this.child.status} — ${seconds}s${tokens}]`;
  }

  private async refresh(): Promise<void> {
    if (this.closed) return;
    // A finished child has no client to read: `runChild` stopped it. Keep whatever was
    // fetched while it ran, and say where the digest went if nothing was.
    if (this.child.status === "done") {
      if (this.lines.length === 0 || this.lines[0] === LOADING) {
        this.lines = ["this child has finished; its digest is in the tool result"];
      }
      this.header = this.headerText();
      this.tui.requestRender();
      return;
    }
    try {
      const [messages, stats] = await Promise.all([
        this.child.client.getMessages(),
        this.child.client.getSessionStats(),
      ]);
      this.lines = transcriptLines(messages);
      this.child.tokens = stats.tokens?.total;
      this.child.contextPercent = stats.contextUsage?.percent ?? undefined;
      this.child.sessionFile = stats.sessionFile;
    } catch (error) {
      this.lines = [`cannot read the child transcript: ${String(error)}`];
    }
    this.header = this.headerText();
    this.tui.requestRender();
  }

  handleInput(data: string): void {
    if (matchesKey(data, "escape") || matchesKey(data, "q")) {
      this.close("close");
      return;
    }
    if (matchesKey(data, "r")) {
      void this.refresh();
      return;
    }
    if (matchesKey(data, "s")) {
      this.close("send");
      return;
    }
    if (matchesKey(data, "a")) {
      this.close("abort");
    }
  }

  render(width: number): readonly string[] {
    const footer = this.theme.fg("dim", "Esc close • r refresh • s send to main • a abort");
    const body = this.lines.slice(-Math.max(1, 20));
    return [this.theme.fg("accent", this.header), ...body, footer].map((line) =>
      truncateToWidth(line, width),
    );
  }

  invalidate(): void {
    // Nothing is cached beyond `lines`; a theme change only affects the header and footer,
    // which are rebuilt on the next render.
  }

  dispose(): void {
    this.closed = true;
    this.unsubscribe?.();
  }

  private close(action: LiveViewAction): void {
    this.closed = true;
    this.unsubscribe?.();
    this.done(action);
  }
}

/** What the live-view actions need from the command context, injected so `index.ts` stays wiring. */
export interface LiveViewHost {
  ui: ExtensionUIContext;
  mode: ExtensionContext["mode"];
  /** `pi.sendUserMessage(text, { deliverAs: "followUp" })`, passed in by the caller (Q83). */
  sendToMain(text: string): void;
}

/** Stop one child after a confirmation. The tokens are already spent; the prompt says so. */
export async function abortLiveChild(child: LiveChild, host: LiveViewHost): Promise<void> {
  const yes = await host.ui.confirm(
    "Abort child",
    `Stop ${child.label}? Its tokens are already spent; the session file stays for resume.`,
  );
  if (!yes) return;
  try {
    await child.client.abort();
    host.ui.notify(`brief: aborted ${child.label}`, "info");
  } catch (error) {
    host.ui.notify(`brief: abort failed: ${String(error)}`, "error");
  }
}

/**
 * Pull the child's last assistant text into the main session (Q83). The child cannot push:
 * it is a separate process. The human chooses the size, because the digest is the only
 * thing here that costs main-session tokens.
 */
export async function sendLiveChildToMain(child: LiveChild, host: LiveViewHost): Promise<void> {
  let text: string | null = null;
  let stats: ChildStats | undefined;
  try {
    text = await child.client.getLastAssistantText();
    stats = await child.client.getSessionStats();
  } catch {
    // The child is already gone; the message below says so.
  }
  if (text === null || text.trim() === "") {
    host.ui.notify(`brief: ${child.label} has no assistant text yet`, "warning");
    return;
  }

  const what = await host.ui.select("Send to the main session", [
    "envelope + 1000-character preview",
    "full digest",
  ]);
  if (what === undefined) return;

  const tokens = stats?.tokens?.total ?? child.tokens;
  const percent = stats?.contextUsage?.percent ?? child.contextPercent;
  const session = stats?.sessionFile ?? child.sessionFile;
  const envelope = `[${child.label} ${child.status} tokens=${tokens ?? "?"} ctx=${percent === undefined || percent === null ? "?" : `${Math.round(percent)}%`} session=${session ?? "none"}]`;
  const body =
    what === "full digest"
      ? text
      : `${text.slice(0, 1_000)}${text.length > 1_000 ? "\n[preview truncated]" : ""}`;
  host.sendToMain(`${envelope}\n${body}`);
  host.ui.notify(
    `brief: sent ${child.label}'s ${what === "full digest" ? "digest" : "preview"} to the main session`,
    "info",
  );
}

/** The action menu for one live child. Loops until the human closes it. */
export async function manageLiveChild(child: LiveChild, host: LiveViewHost): Promise<void> {
  for (;;) {
    const action = await host.ui.select(`[${child.label}] ${child.status}`, [
      "watch the transcript",
      "steer (after the current tool calls)",
      "follow up (after the current turn)",
      "abort",
      "send to the main session",
      "close",
    ]);
    if (action === undefined || action === "close") return;

    if (action === "watch the transcript") {
      if (host.mode !== "tui") {
        host.ui.notify("brief: the transcript overlay needs the interactive TUI", "warning");
        continue;
      }
      const result = await host.ui.custom<LiveViewAction>(
        (tui, theme, _keybindings, done) => new LiveViewComponent(tui, theme, child, done),
        { overlay: true },
      );
      if (result === "send") await sendLiveChildToMain(child, host);
      else if (result === "abort") await abortLiveChild(child, host);
      continue;
    }

    if (action === "steer (after the current tool calls)") {
      const text = await host.ui.input(
        `Steer ${child.label}`,
        "the child sees this after its current tool calls",
      );
      if (text !== undefined && text.trim() !== "") {
        try {
          await child.client.steer(text);
          host.ui.notify(`brief: steered ${child.label}`, "info");
        } catch (error) {
          host.ui.notify(`brief: steer failed: ${String(error)}`, "error");
        }
      }
      continue;
    }

    if (action === "follow up (after the current turn)") {
      const text = await host.ui.input(
        `Follow up to ${child.label}`,
        "the child sees this after the current turn",
      );
      if (text !== undefined && text.trim() !== "") {
        try {
          await child.client.followUp(text);
          host.ui.notify(`brief: queued a follow-up for ${child.label}`, "info");
        } catch (error) {
          host.ui.notify(`brief: follow-up failed: ${String(error)}`, "error");
        }
      }
      continue;
    }

    if (action === "abort") {
      await abortLiveChild(child, host);
      continue;
    }

    if (action === "send to the main session") {
      await sendLiveChildToMain(child, host);
    }
  }
}
