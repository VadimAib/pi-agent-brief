/**
 * wake.ts — the background-job wake-up lifecycle (Q108), extracted from `index.ts`
 * (Q104/Q111).
 *
 * A finished job's digest is pushed into the session instead of being polled for. The
 * debounce, the busy/dialog gates and the quiet-after-abort rule live here; `index.ts`
 * only forwards the events that change those gates.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { takeUnreported } from "./jobs.ts";
import { jobReportText } from "./ui.ts";

/** The custom message type a finished background job pushes into the session (Q108). */
export const JOB_MESSAGE_TYPE = "agent-job";
/** Jobs that finish close together are reported in one message, not one turn each. */
export const WAKE_DEBOUNCE_MS = 200;

/** The session state the wake-up waits on. */
export interface WakeGates {
  /** True while the main session runs a turn. */
  busy: () => boolean;
  /** True after an abort: the digest lands in context without starting a turn. */
  quiet: () => boolean;
  /** Open extension dialogs; a wake-up waits for them so no turn starts behind a screen. */
  uiPrompts: () => number;
}

export interface Wake {
  /** Deliver every finished job's digest now. */
  flush(): void;
  /** Debounce a delivery so jobs that finish together produce one message. */
  schedule(): void;
}

export function createWake(pi: ExtensionAPI, gates: WakeGates): Wake {
  let timer: ReturnType<typeof setTimeout> | undefined;

  /**
   * `triggerTurn` starts a run so the model reads the digest without polling; after an
   * abort it is false, so the digest lands in the context without spending a turn the user
   * did not ask for.
   */
  const flush = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    const ready = takeUnreported();
    if (ready.length === 0) return;
    const content = ready.map(({ jobId, job }) => jobReportText({ ...job, jobId })).join("\n\n");
    try {
      pi.sendMessage(
        {
          customType: JOB_MESSAGE_TYPE,
          content,
          display: true,
          details: { jobs: ready.map(({ jobId }) => jobId) },
        },
        { triggerTurn: !gates.quiet() },
      );
    } catch {
      // This runs from a timer callback, where a throw would take the whole process down.
    }
  };

  const schedule = (): void => {
    if (timer !== undefined) return;
    timer = setTimeout(() => {
      timer = undefined;
      // While the agent works, the digest waits for agent_settled instead of interrupting it.
      if (!gates.busy() && gates.uiPrompts() === 0) flush();
    }, WAKE_DEBOUNCE_MS);
    timer.unref?.();
  };

  return { flush, schedule };
}
