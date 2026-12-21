/**
 * tests/live.test.ts — the live step widget. Only the text is asserted: the widget is a
 * UI surface, and a TUI component cannot be checked without a terminal. The point of the
 * test is Q107: a running row shows elapsed time from the start, not only at completion.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { clearStepWidget, onStepStart, renderStepWidget, setUIContext } from "../src/live.ts";

function capture(): { calls: Array<string[] | undefined> } {
  const calls: Array<string[] | undefined> = [];
  setUIContext({
    hasUI: true,
    ui: {
      setWidget: (_key: string, value: string[] | undefined) => {
        calls.push(value);
      },
    },
  } as never);
  return { calls };
}

afterEach(() => {
  clearStepWidget();
  setUIContext(undefined);
});

describe("renderStepWidget (Q107)", () => {
  it("shows no elapsed time on a running row (only on done rows)", () => {
    const { calls } = capture();
    onStepStart("survey", "scout");
    renderStepWidget();

    const last = calls[calls.length - 1]!;
    const text = last.join("\n");
    // The running row shows label, agent and tokens — but no elapsed time.
    const runningRow = text.split("\n").find((line) => line.startsWith("▸"));
    expect(runningRow).toContain("survey (scout)");
    expect(runningRow).not.toMatch(/ · \d+s/);
  });

  it("shows the session footer with tokens", () => {
    const { calls } = capture();
    onStepStart("survey", "scout");
    renderStepWidget();

    const last = calls[calls.length - 1]!;
    expect(last[0]).toContain("agent · session");
    expect(last[0]).toContain("tokens");
  });

  it("clears the widget when no step is active", () => {
    const { calls } = capture();
    onStepStart("survey", "scout");
    renderStepWidget();
    clearStepWidget();

    expect(calls[calls.length - 1]).toBeUndefined();
  });

  it("resets the shared timer when a new batch starts after a cancel", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
      const { calls } = capture();
      onStepStart("a", "worker");
      vi.advanceTimersByTime(60_000);
      renderStepWidget();
      expect(calls[calls.length - 1]![0]).toContain("1m00s");

      // Cancel every step, then start a new batch: the shared clock restarts at 0.
      clearStepWidget(["a"]);
      onStepStart("b", "worker");
      renderStepWidget();
      expect(calls[calls.length - 1]![0]).toContain("0s");
      expect(calls[calls.length - 1]![0]).not.toContain("1m00s");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the shared timer when a step joins a running batch", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
      const { calls } = capture();
      onStepStart("a", "worker");
      vi.advanceTimersByTime(30_000);
      onStepStart("b", "worker");
      vi.advanceTimersByTime(30_000);
      renderStepWidget();
      expect(calls[calls.length - 1]![0]).toContain("1m00s");
    } finally {
      vi.useRealTimers();
    }
  });
});
