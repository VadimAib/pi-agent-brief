/**
 * live.test.ts — the live view's pure parts: the registry and the two text builders (Q82).
 * The overlay component is not tested: a TUI component cannot be asserted on without a
 * terminal, and it is a thin wrapper over `transcriptLines`.
 */

import { describe, expect, it } from "vitest";
import {
  createLiveRegistry,
  liveListEntries,
  liveListText,
  transcriptLines,
  type LiveChild,
} from "../src/live.ts";
import type { ChildClient } from "../src/runner.ts";

function child(label: string, extra: Partial<LiveChild> = {}): LiveChild {
  return {
    label,
    agent: "scout",
    client: {} as ChildClient,
    startedAt: 1_000,
    status: "running",
    ...extra,
  };
}

describe("createLiveRegistry", () => {
  it("adds, reads and lists children", () => {
    const registry = createLiveRegistry();
    registry.add(child("a"));
    registry.add(child("b"));
    expect(registry.get("a")?.label).toBe("a");
    expect(registry.list().map((entry) => entry.label)).toEqual(["a", "b"]);
  });

  it("marks a child done without dropping it, so a late overlay can still show it", () => {
    const registry = createLiveRegistry();
    const live = child("a");
    registry.add(live);
    registry.end("a", { tokens: 100 });
    expect(registry.get("a")).toMatchObject({ status: "done", tokens: 100 });
    // The same object: an overlay opened before the end must see the new status.
    expect(live.status).toBe("done");
    expect(live.tokens).toBe(100);
  });

  it("ignores end() for an unknown label", () => {
    const registry = createLiveRegistry();
    expect(() => registry.end("ghost")).not.toThrow();
    expect(registry.list()).toEqual([]);
  });

  it("evicts the oldest entry at the limit", () => {
    const registry = createLiveRegistry(2);
    registry.add(child("a"));
    registry.add(child("b"));
    registry.add(child("c"));
    expect(registry.list().map((entry) => entry.label)).toEqual(["b", "c"]);
  });

  it("clears", () => {
    const registry = createLiveRegistry();
    registry.add(child("a"));
    registry.clear();
    expect(registry.list()).toEqual([]);
  });
});

describe("liveListText", () => {
  it("says so when nothing is running", () => {
    expect(liveListText([], 0)).toContain("No brief children are running");
  });

  it("lists running children first, with elapsed seconds and tokens", () => {
    const text = liveListText(
      [
        child("done", { status: "done", startedAt: 0, tokens: 500 }),
        child("live", { startedAt: 1_000, tokens: 120 }),
      ],
      6_000,
    );
    const lines = text.split("\n");
    expect(lines[0]).toBe("live (scout) — 5s, 120 tokens running");
    expect(lines[1]).toBe("done (scout) — 6s, 500 tokens done");
  });

  it("omits the token figure when the child has not reported one", () => {
    expect(liveListText([child("a", { startedAt: 0 })], 2_000)).toBe(
      "a (scout) — 2s running",
    );
  });

  it("pairs each line with its child, in the same order the text uses", () => {
    const done = child("done", { status: "done", startedAt: 0 });
    const live = child("live", { startedAt: 1_000 });
    const entries = liveListEntries([done, live], 6_000);
    expect(entries.map((entry) => entry.child)).toEqual([live, done]);
    expect(entries.map((entry) => entry.line)).toEqual(
      liveListText([done, live], 6_000).split("\n"),
    );
  });
});

describe("transcriptLines", () => {
  it("renders a string body as role: text", () => {
    expect(transcriptLines([{ role: "assistant", content: "hello" }])).toEqual([
      "assistant: hello",
    ]);
  });

  it("joins text parts and names tool calls", () => {
    const lines = transcriptLines([
      {
        role: "assistant",
        content: [
          { type: "text", text: "looking" },
          { type: "toolCall", name: "read" },
        ],
      },
    ]);
    expect(lines).toEqual(["assistant: looking", "  [tool: read]"]);
  });

  it("indents continuation lines", () => {
    expect(transcriptLines([{ role: "user", content: "one\ntwo" }])).toEqual([
      "user: one",
      "  two",
    ]);
  });

  it("cuts a long message and marks the cut", () => {
    const lines = transcriptLines([{ role: "assistant", content: "x".repeat(50) }], 10, 10);
    expect(lines[0]).toBe(`assistant: ${"x".repeat(10)}…`);
  });

  it("keeps only the last maxLines", () => {
    const messages = Array.from({ length: 10 }, (_, index) => ({
      role: "assistant",
      content: `m${index}`,
    }));
    const lines = transcriptLines(messages, 3);
    expect(lines).toEqual(["assistant: m7", "assistant: m8", "assistant: m9"]);
  });

  it("skips shapes it does not understand instead of throwing", () => {
    expect(transcriptLines([null, 42, {}, { role: "assistant" }])).toEqual([
      "assistant: ",
    ]);
  });
});
