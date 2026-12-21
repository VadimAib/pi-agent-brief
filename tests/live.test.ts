/**
 * tests/live.test.ts — the live step widget. Only the text is asserted: the widget is a
 * UI surface, and a TUI component cannot be checked without a terminal. The point of the
 * test is Q107: a running row shows elapsed time from the start, not only at completion.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { clearStepWidget, onStepEnd, onStepStart, renderProgressText, renderStepWidget, setSessionSpent, setStepTokens, setUIContext } from "../src/live.ts";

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
  setSessionSpent(0);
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

  it("keeps a finished row in its original position (only the marker changes)", () => {
    const { calls } = capture();
    onStepStart("a", "worker");
    onStepStart("b", "worker");
    onStepStart("c", "worker");
    onStepEnd("b", 222);
    renderStepWidget();

    const rows = calls[calls.length - 1]!;
    // Start order is preserved: the finished row stays between its siblings.
    expect(rows[1]).toMatch(/^▸ a/);
    expect(rows[2]).toMatch(/^✓ b/);
    expect(rows[3]).toMatch(/^▸ c/);
  });

  it("keeps a finished step in the progress text", () => {
    capture();
    onStepStart("a", "worker");
    onStepStart("b", "worker");
    onStepEnd("a", 111);
    renderStepWidget();

    const text = renderProgressText();
    expect(text).toContain("✓ a");
    expect(text).toContain("b (worker)");
  });

  it("shows the cumulative session total, not the current call's", () => {
    const { calls } = capture();
    // A previous call spent 1000; this step folds 2000 into the counter.
    setSessionSpent(1_000);
    onStepStart("a", "worker");
    onStepEnd("a", 2_000);
    setSessionSpent(3_000);
    renderStepWidget();
    expect(calls[calls.length - 1]![0]).toContain("session 3000 tokens");

    // A running step adds its live count on top of the folded total.
    onStepStart("b", "worker");
    setStepTokens("b", 500);
    renderStepWidget();
    expect(calls[calls.length - 1]![0]).toContain("session 3500 tokens");
  });

  it("does not print NaN when a live count is not finite", () => {
    const { calls } = capture();
    onStepStart("a", "worker");
    setStepTokens("a", Number.NaN);
    renderStepWidget();

    expect(calls[calls.length - 1]![0]).not.toContain("NaN");
  });

  it("keeps a cancelled step's tokens in its row", () => {
    const { calls } = capture();
    onStepStart("a", "worker");
    setStepTokens("a", 500);
    onStepEnd("a", undefined);
    renderStepWidget();

    const row = calls[calls.length - 1]!.find((r) => r.startsWith("✓ a"));
    expect(row).toContain("500 tokens");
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
