/**
 * tests/live.test.ts — the live step widget. Only the text is asserted: the widget is a
 * UI surface, and a TUI component cannot be checked without a terminal. The point of the
 * test is Q107: a running row shows elapsed time from the start, not only at completion.
 */

import { afterEach, describe, expect, it } from "vitest";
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
  it("shows elapsed time on a running row", () => {
    const { calls } = capture();
    onStepStart("survey", "scout");
    renderStepWidget();

    const last = calls[calls.length - 1]!;
    expect(last.join("\n")).toContain("▸ survey (scout) · 0s");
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
});
