/**
 * confinement.ts — integration with the pi-confinement Pi extension.
 *
 * pi-confinement is a separate Pi extension (`/confine`, `confinement_status` tool,
 * `tool_call` guard, `pi-confinement` widget) that manages the sandbox policy from
 * `.pi/sandbox.json`. pi-agent-brief uses pi-confinement-core directly to sandbox its
 * child spawns. This module makes the two cooperate through the host's shared event
 * bus (`pi.events`) so they report a single confinement level and never run children
 * unsandboxed when pi-confinement says unavailable.
 *
 * Event contract (both extensions use pi.events on the same channel):
 *
 *   pi-confinement emits:  pi.events.emit("pi-confinement:state", {
 *     level: "none" | "policy" | "kernel",
 *     enabled: boolean,
 *     probeError?: string,
 *   })
 *
 *   Unavailability is signalled by `probeError` (non-undefined) together with
 *   `level: "none"` — pi-confinement never emits `level: "unavailable"`.
 *   pi-agent-brief treats any `probeError` as `"unavailable"` and fails closed.
 *
 *   pi-agent-brief listens: pi.events.on("pi-confinement:state", handler)
 *
 * Detection: pi-confinement is considered loaded when its `confinement_status` tool
 * is registered (visible via pi.getAllTools()) or when a state event arrives. The
 * last known state is kept in memory and handed to the agent tool so every child run
 * reports the same level the user sees in the pi-confinement status line.
 *
 * Fail closed: when pi-confinement reports `unavailable`, wrapWithSandboxArgv throws
 * instead of falling back to an unsandboxed spawn. A headless child has no one to ask,
 * so degrading to passthrough would be a permission bypass.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export type ConfinementLevel = "none" | "policy" | "kernel" | "unavailable";

export interface ConfinementState {
  level: ConfinementLevel;
  enabled: boolean;
  probeError?: string;
}

/** Event channel shared with pi-confinement on the host's event bus. */
export const CONFINEMENT_STATE_CHANNEL = "pi-confinement:state";

/** Event channel pi-agent-brief uses to announce sandboxed child lifecycle. */
export const SANDBOX_CHILD_CHANNEL = "pi-agent-brief:sandbox";

export interface SandboxChildEvent {
  action: "child-start" | "child-stop";
  level: ConfinementLevel | undefined;
  pid?: number;
}

export interface ConfinementIntegration {
  /** Last known state from pi-confinement, or undefined when not detected. */
  readonly state: ConfinementState | undefined;
  /** True when pi-confinement is detected as loaded. */
  readonly isLoaded: boolean;
  /** The level to report, or undefined when pi-confinement is not loaded. */
  readonly level: ConfinementLevel | undefined;
  /** Subscribe to state changes. Returns an unsubscribe function. */
  subscribe(handler: (state: ConfinementState | undefined) => void): () => void;
  /** Drop the event-bus subscription. Safe to call multiple times. */
  dispose(): void;
}

/**
 * Build the integration with pi-confinement.
 *
 * Detection at load time: `getAllTools()` lists `confinement_status` when
 * pi-confinement is registered. The integration also subscribes to the shared event
 * bus so runtime level changes (on/off, allow/deny, probe result) are reflected
 * without a reload.
 */
export function createConfinementIntegration(pi: ExtensionAPI): ConfinementIntegration {
  let state: ConfinementState | undefined;
  let isLoaded = false;
  const subscribers = new Set<(state: ConfinementState | undefined) => void>();

  const notify = (): void => {
    const snapshot = state;
    for (const handler of subscribers) handler(snapshot);
  };

  const apply = (next: ConfinementState | undefined): void => {
    state = next;
    isLoaded = next !== undefined;
    notify();
  };

  // Detect at load time: pi-confinement's tool is registered by the host.
  // `getAllTools` may not exist on a minimal or faked ExtensionAPI; treat its absence
  // as "not yet known" — a state event on the bus can still prove pi-confinement later.
  if (typeof pi.getAllTools === "function") {
    try {
      for (const tool of pi.getAllTools()) {
        if (tool.name === "confinement_status") {
          isLoaded = true;
          break;
        }
      }
    } catch {
      // getAllTools threw: treat as not detected; events can still set state later.
    }
  }

  // Subscribe to state events from pi-confinement. A state event arriving proves
  // the extension is loaded even if its tool is not yet listed (load-order edge).
  // `events` may not exist on a minimal or faked ExtensionAPI; skip silently then.
  let unsubscribe = (): void => {
    // no-op
  };
  if (pi.events !== undefined && typeof pi.events.on === "function") {
    unsubscribe = pi.events.on(CONFINEMENT_STATE_CHANNEL, (data: unknown) => {
      if (typeof data !== "object" || data === null) return;
      const record = data as { level?: unknown; enabled?: unknown; probeError?: unknown };
      const level =
        record.level === "none" || record.level === "policy" || record.level === "kernel"
          || record.level === "unavailable"
          ? (record.level as ConfinementLevel)
          : undefined;
      if (level === undefined) return;
      apply({
        level,
        enabled: typeof record.enabled === "boolean" ? record.enabled : true,
        ...(typeof record.probeError === "string" ? { probeError: record.probeError } : {}),
      });
    });
  }

  return {
    get state(): ConfinementState | undefined {
      return state;
    },
    get isLoaded(): boolean {
      return isLoaded;
    },
    get level(): ConfinementLevel | undefined {
      return state?.level;
    },
    subscribe(handler: (state: ConfinementState | undefined) => void): () => void {
      subscribers.add(handler);
      handler(state); // current state immediately
      return () => {
        subscribers.delete(handler);
      };
    },
    dispose(): void {
      unsubscribe();
    },
  };
}

/**
 * Resolve the sandbox level to use for a child run.
 *
 * When pi-confinement is loaded and reports `unavailable`, fail closed: throw so the
 * caller refuses to spawn an unsandboxed child. When pi-confinement reports a concrete
 * level, return it so the child is wrapped under that level (pi-confinement-core still
 * performs the actual wrapSpawn). When pi-confinement is not loaded, return undefined
 * and the caller falls back to its own direct pi-confinement-core probe.
 */
export function resolveConfinementLevel(
  integration: ConfinementIntegration,
): ConfinementLevel | undefined {
  if (!integration.isLoaded) return undefined;
  // pi-confinement never emits `level: "unavailable"`; it reports unavailability as
  // `level: "none"` with a non-undefined `probeError`. Treat any probeError as
  // `"unavailable"` so the documented fail-closed behaviour works through the bus.
  if (integration.state?.probeError !== undefined) return "unavailable";
  return integration.level;
}

/**
 * Announce a sandboxed child lifecycle event on the shared event bus, so
 * pi-confinement (or any other extension) can track pi-agent-brief's sandboxed spawns.
 */
export function announceSandboxChild(event: SandboxChildEvent, pi: ExtensionAPI): void {
  try {
    pi.events.emit(SANDBOX_CHILD_CHANNEL, event);
  } catch {
    // The event bus is best-effort; a failure here must not stop a child run.
  }
}
